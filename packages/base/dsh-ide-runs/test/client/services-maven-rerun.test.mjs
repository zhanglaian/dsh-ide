/**
 * 票 05：**Maven 统一重跑**的客户端回归。
 *
 * 覆盖三块（不渲染组件，全部打在公开面上）：
 *   1. 来源展示：Maven 来源有本地化名称 + `label` 作为 tooltip 补充，8 种语言都齐；
 *   2. 按钮矩阵（`services-actions.ts`）：Maven 来源的实例只有「重跑」（经工具动作）
 *      与「停止」，动作不可用时禁用并给可读原因；有配置的实例保持票 04 行为；
 *   3. 重跑计划与执行（`services-rerun.ts`）：配置 → 先停再按原模式启动；Maven →
 *      先停再 `invokeToolAction('maven.execute')`（并在调用前把实例写进共享上下文）；
 *      计划为 none 时**不停止、不启动**（不做错事）。
 */
import assert from 'node:assert/strict'

const actions = await import('../../.scratch/client/client/services-actions.js')
const rerun = await import('../../.scratch/client/client/services-rerun.js')
const bridge = await import('../../.scratch/client/client/workbench-bridge.js')
const remote = await import('../../.scratch/client/client/remote.js')
const originLabel = await import('../../.scratch/client/client/origin-label.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体（可异步）。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/** 造一条 Maven 来源的运行实例（Maven 执行没有 configId）。 */
function mavenRun(overrides = {}) {
  return {
    id: 'run_maven_1',
    label: 'Maven: order-service [package]',
    kind: 'maven',
    module: 'order-service',
    cwd: '/w',
    argv: ['./mvnw', '-pl', 'order-service', 'package'],
    status: 'running',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    origin: { source: 'maven', label: 'order-service package' },
    ...overrides,
  }
}

/** 造一条由运行配置启动的实例。 */
function configRun(overrides = {}) {
  return {
    ...mavenRun(),
    id: 'run_cfg_1',
    kind: 'java-application',
    configId: 'cfg_1',
    origin: { source: 'services' },
    ...overrides,
  }
}

/** 最小的运行配置（带宿主能力；调试可用性只读 `capability.debug`）。 */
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
 * 假工作台：记录工具动作注册/调用与共享上下文写入。
 * @param options - `actions` = listToolActions 返回的动作；`invoke` 覆盖调用行为。
 * @returns 调用记录 + 服务面。
 */
function fakeWorkbench(options = {}) {
  const calls = { selectRun: [], invoke: [], listed: 0 }
  const toolActions = options.actions ?? [{ id: 'maven.execute', paneId: 'maven', mode: 'run', title: () => 'Maven' }]
  const service = {
    snapshot: () => Object.freeze({}),
    subscribe: () => () => undefined,
    selectRunConfig: () => undefined,
    selectRun: (sessionId, runId) => {
      calls.selectRun.push({ sessionId, runId })
    },
    clearRun: () => undefined,
    reveal: () => ({ ok: true }),
    openPane: () => undefined,
    listToolActions: () => {
      calls.listed += 1
      return toolActions
    },
    subscribeToolActions: () => () => undefined,
    invokeToolAction: async (actionId, sessionId) => {
      calls.invoke.push({ actionId, sessionId })
      if (options.invoke === undefined) return true
      return options.invoke(actionId, sessionId)
    },
  }
  return { calls, service }
}

/** 每个检查前把模块状态归零。 */
function resetAll() {
  bridge.resetWorkbenchBridge()
  remote.installRunsClient(undefined)
}

/** 装一个最小的运行面。 */
function installRunsFace(overrides = {}) {
  const calls = { stop: [], devStop: [], devDetach: [], devAttach: [], launch: [] }
  remote.installRunsClient({
    runs: {
      // 真实客户端面一定有 `launchList`：启动尝试的路由会在配置未加载时拉一次
      // （`ensureLaunchConfigs`）。测试替身补齐这个端点，别让缺方法变成同步异常。
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
      async stop(sessionId, id) {
        calls.stop.push({ sessionId, id })
        return overrides.stop ?? { ok: true, value: { ok: true } }
      },
      async devStop(sessionId) {
        calls.devStop.push({ sessionId })
        return overrides.devStop ?? { ok: true, value: { ok: true } }
      },
      async devDetach(sessionId, runId) {
        calls.devDetach.push({ sessionId, runId })
        return overrides.devDetach ?? { ok: true, value: { ok: true } }
      },
      async devAttach(sessionId, runId) {
        calls.devAttach.push({ sessionId, runId })
        return overrides.devAttach ?? { ok: true, value: { ok: true } }
      },
      async launchRun(sessionId, id, mode, origin) {
        calls.launch.push({ sessionId, id, mode, origin })
        return overrides.launch ?? { ok: true, value: { ok: true, run: { id: 'run_new' } } }
      },
    },
  })
  return calls
}

// ───────────────────────── 来源展示（8 语言） ─────────────────────────

await check('★ Maven 来源：本地化名称 + label 只作 tooltip 补充；8 种语言都有 origin.maven', () => {
  assert.equal(originLabel.originChipOf({ source: 'maven' }), 'Maven 工具窗')
  assert.equal(originLabel.originDetailOf({ source: 'maven', label: 'order-service package' }), 'Maven 工具窗 · order-service package')
  assert.equal(locale.zh['origin.maven'], 'Maven 工具窗')
  assert.equal(locale.en['origin.maven'], 'Maven tool window')
  assert.equal(locale.EXTRA_LOCALES.length, 6)
  for (const [language, dictionary] of locale.EXTRA_LOCALES) {
    assert.equal(typeof dictionary['origin.maven'], 'string', `${language} 缺 origin.maven`)
    assert.ok(dictionary['origin.maven'].trim().length > 0, `${language} 的 origin.maven 不能为空`)
  }
  // 新加的两条重跑文案也必须 8 语言齐全（缺一条那种语言会退回中文）。
  for (const key of ['svc.act.mavenRerun', 'svc.act.mavenRerunUnavailable']) {
    assert.equal(typeof locale.zh[key], 'string')
    assert.equal(typeof locale.en[key], 'string')
    for (const [language, dictionary] of locale.EXTRA_LOCALES) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
    }
  }
})

// ───────────────────────── 按钮矩阵 ─────────────────────────

await check('★★ Maven 来源：动作可用 → 只能停止 + 重跑（经工具动作）；不可用 → 重跑禁用并给原因', () => {
  const run = mavenRun()
  const ready = actions.servicesActionsOf({ run, config: undefined, mavenActionAvailable: true })
  assert.equal(ready.canRun, false, 'Maven 执行没有运行配置，不该出现假的运行按钮')
  assert.equal(ready.canDebug, false, 'Maven 执行绝不能出现假调试按钮')
  assert.equal(ready.canStop, true)
  assert.equal(ready.canRerun, true, '票 05：Maven 来源可以经工具动作重跑')
  assert.equal(ready.rerunReason, undefined)

  const missing = actions.servicesActionsOf({ run, config: undefined, mavenActionAvailable: false })
  assert.equal(missing.canRerun, false, '工具动作不在时不能假装能重跑')
  assert.match(missing.rerunReason, /Maven 工具动作未注册/u)
  assert.equal(missing.canStop, true, '动作不在也仍然可以停止')
})

await check('★ AI / 旧记录起的 maven-kind 实例（source=unknown）：仍按票 04 只允许停止', () => {
  const run = mavenRun({ origin: { source: 'unknown' } })
  const result = actions.servicesActionsOf({ run, config: undefined, mavenActionAvailable: true })
  assert.equal(result.canRerun, false, '不是 Maven 工具窗起的实例不能拿 Maven 动作去重跑')
  assert.match(result.rerunReason, /Maven 执行只能停止/u)
})

await check('★ 有运行配置的实例保持票 04 行为（运行 / 调试 / 重跑按配置）', () => {
  const result = actions.servicesActionsOf({ run: configRun(), config: config(), mavenActionAvailable: false })
  assert.equal(result.canRun, true)
  assert.equal(result.canRerun, true)
  assert.equal(result.canDebug, true)
})

// ───────────────────────── 重跑计划 ─────────────────────────

await check('★★ 计划矩阵：配置 → launch；Maven → maven；动作缺失 / 非配置 → none + 可读原因', () => {
  assert.deepEqual(
    rerun.rerunPlanOf({ run: configRun(), config: config(), mavenActionAvailable: false }),
    { kind: 'launch', configId: 'cfg_1', mode: 'run', restoreDev: false },
  )
  assert.deepEqual(
    rerun.rerunPlanOf({ run: mavenRun(), config: undefined, mavenActionAvailable: true }),
    { kind: 'maven', runId: 'run_maven_1' },
  )
  const unavailable = rerun.rerunPlanOf({ run: mavenRun(), config: undefined, mavenActionAvailable: false })
  assert.equal(unavailable.kind, 'none')
  assert.match(unavailable.reason, /Maven 工具动作未注册/u)

  const terminal = rerun.rerunPlanOf({
    run: mavenRun({ origin: undefined, kind: 'custom', terminal: true }),
    config: undefined,
    mavenActionAvailable: true,
  })
  assert.equal(terminal.kind, 'none')
  assert.match(terminal.reason, /不是由运行配置启动/u)

  const auto = rerun.rerunPlanOf({
    run: configRun({ dev: { phase: 'running' } }),
    config: config({ autoHotReload: true }),
    mavenActionAvailable: false,
  })
  assert.equal(auto.kind, 'launch')
  assert.equal(auto.restoreDev, false, '配置开启自动热更新时由宿主在启动后 attach，客户端不能重复挂')
})

// ───────────────────────── 执行 ─────────────────────────

await check('★★ Maven 重跑：先停旧实例，再调 maven.execute；调用前把实例写进共享上下文', async () => {
  resetAll()
  const runs = installRunsFace()
  const { calls, service } = fakeWorkbench()
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', { run: mavenRun(), mavenActionAvailable: true })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(runs.stop, [{ sessionId: 's1', id: 'run_maven_1' }], '重跑前必须停掉旧实例（否则端口冲突）')
  assert.deepEqual(calls.selectRun, [{ sessionId: 's1', runId: 'run_maven_1' }], '调用动作前必须把实例写进上下文（动作按 runId 精确重跑）')
  assert.deepEqual(calls.invoke, [{ actionId: 'maven.execute', sessionId: 's1' }], '必须调用 Maven 工具动作，而不是自己拼启动')
  assert.deepEqual(runs.launch, [], 'Maven 重跑不能走运行配置启动路径')
})

await check('★ Maven 重跑：实例已结束（非 live）→ 不停，直接调动作', async () => {
  resetAll()
  const runs = installRunsFace()
  const { calls, service } = fakeWorkbench()
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', {
    run: mavenRun({ status: 'stopped' }),
    mavenActionAvailable: true,
  })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(runs.stop, [])
  assert.deepEqual(calls.invoke, [{ actionId: 'maven.execute', sessionId: 's1' }])
})

await check('★ Maven 重跑不依赖 runs Remote 面（已结束实例直接交给工具动作；宿主侧起 run）', async () => {
  resetAll()
  const { calls, service } = fakeWorkbench()
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', { run: mavenRun({ status: 'stopped' }), mavenActionAvailable: true })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(calls.invoke, [{ actionId: 'maven.execute', sessionId: 's1' }])
})

await check('★ 动作抛错（例如执行记录丢失）→ 可读原因返回，面板显示 notice（不静默、不再跑别的）', async () => {
  resetAll()
  const runs = installRunsFace()
  const { service } = fakeWorkbench({
    invoke: async () => {
      throw new Error('找不到这条 Maven 执行的记录')
    },
  })
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', { run: mavenRun({ status: 'stopped' }), mavenActionAvailable: true })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /找不到这条 Maven 执行的记录/u)
  assert.deepEqual(runs.launch, [])
})

await check('★★ 计划 none（动作未注册）：不停止、不启动、不调动作 —— 只返回禁用原因', async () => {
  resetAll()
  const runs = installRunsFace()
  const { calls, service } = fakeWorkbench()
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', { run: mavenRun(), mavenActionAvailable: false })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /Maven 工具动作未注册/u)
  assert.deepEqual(runs.stop, [], '不能先停再发现不能重跑')
  assert.deepEqual(calls.invoke, [])
})

await check('★ 有配置的重跑保持票 04 行为：先停，再按配置以 services 来源、原模式启动', async () => {
  resetAll()
  const runs = installRunsFace()
  const outcome = await rerun.rerunService('s1', { run: configRun(), config: config(), mavenActionAvailable: false })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(runs.stop, [{ sessionId: 's1', id: 'run_cfg_1' }])
  assert.deepEqual(runs.launch, [{ sessionId: 's1', id: 'cfg_1', mode: 'run', origin: { source: 'services' } }])
})

await check('★★ 热更新（attach）实例重跑：先 devDetach 再 stop，以 run 模式重启，最后对新实例 devAttach', async () => {
  resetAll()
  const runs = installRunsFace()
  const run = configRun({ dev: { phase: 'running' } })
  const outcome = await rerun.rerunService('s1', { run, config: config(), mavenActionAvailable: false })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(runs.devDetach, [{ sessionId: 's1', runId: 'run_cfg_1' }], '有 record.dev 的实例必须先摘热更新（只摘能力）')
  assert.deepEqual(runs.devStop, [], 'attach 会话不能再走只认 legacy 会话的 devStop')
  assert.deepEqual(runs.stop, [{ sessionId: 's1', id: 'run_cfg_1' }], '摘完能力还要真的把进程停掉')
  assert.equal(runs.launch[0].mode, 'run', '热更新不是启动模式：请求侧是普通 run')
  assert.deepEqual(runs.devAttach, [{ sessionId: 's1', runId: 'run_new' }], '启动后要对新实例重新 attach，热更新才算恢复')
})

await check('★★ 调试实例重跑：请求侧保持 debug（不因为带 record.dev 就退化），且不再额外 attach', async () => {
  resetAll()
  const runs = installRunsFace()
  const run = configRun({ mode: 'debug', dev: { phase: 'watching' } })
  const outcome = await rerun.rerunService('s1', { run, config: config(), mavenActionAvailable: false })
  assert.deepEqual(outcome, { ok: true })
  assert.equal(runs.launch[0].mode, 'debug', '调试身份优先：重跑必须还是 debug 启动')
  assert.deepEqual(runs.devAttach, [], '调试启动自带 dev 会话，不能再 attach（会以 already attached 被拒）')
})

await check('★ 已结束（非 live）的 attach 实例重跑：不重复停，直接启动并 attach 回来', async () => {
  resetAll()
  const runs = installRunsFace()
  const run = configRun({ status: 'stopped', dev: { phase: 'stopped' } })
  const outcome = await rerun.rerunService('s1', { run, config: config(), mavenActionAvailable: false })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(runs.devDetach, [], '已经停掉的实例没有可摘的会话')
  assert.deepEqual(runs.stop, [], '已经停掉的实例不要再停一次')
  assert.deepEqual(runs.devAttach, [{ sessionId: 's1', runId: 'run_new' }], '盘上留着 dev 的记录重跑时要恢复热更新')
})

await check('★ 恢复热更新失败：返回可读原因（进程已经重跑起来了，不能假装热更新还开着）', async () => {
  resetAll()
  const runs = installRunsFace({ devAttach: { ok: true, value: { ok: false, reason: 'missing-pid' } } })
  const run = configRun({ dev: { phase: 'running' } })
  const outcome = await rerun.rerunService('s1', { run, config: config(), mavenActionAvailable: false })
  assert.equal(outcome.ok, false)
  // 客户端没初始化 locale 时 `t()` 返回中文原文（`{p1}` 模板未展开），只钉前缀。
  assert.match(outcome.reason, /热更新没能重新挂上/u)
  assert.deepEqual(runs.launch, [{ sessionId: 's1', id: 'cfg_1', mode: 'run', origin: { source: 'services' } }])
  assert.deepEqual(runs.devAttach, [{ sessionId: 's1', runId: 'run_new' }], '失败原因来自对新实例的 attach 拒绝')
})

await check('★★ 配置 autoHotReload：重跑采用宿主自动 attach 结果，不再第二次 devAttach', async () => {
  resetAll()
  const runs = installRunsFace({
    launch: {
      ok: true,
      value: { ok: true, run: { id: 'run_new' }, hotReload: { ok: true, state: { runId: 'run_new', phase: 'starting' } } },
    },
  })
  const outcome = await rerun.rerunService('s1', {
    run: configRun({ dev: { phase: 'running' } }),
    config: config({ autoHotReload: true }),
    mavenActionAvailable: false,
  })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(runs.devAttach, [], '宿主已经自动 attach，客户端绝不能再调一次（会被 already attached 拒绝）')
  assert.deepEqual(runs.devDetach, [{ sessionId: 's1', runId: 'run_cfg_1' }], '旧实例仍先摘掉热更新再停止')
  assert.deepEqual(runs.launch, [
    { sessionId: 's1', id: 'cfg_1', mode: 'run', origin: { source: 'services' } },
  ])
})

await check('★ 配置 autoHotReload 的自动 attach 失败：重跑返回可读失败，但不影响进程已重跑', async () => {
  resetAll()
  const runs = installRunsFace({
    launch: {
      ok: true,
      value: { ok: true, run: { id: 'run_new' }, hotReload: { ok: false, reason: 'no pid yet' } },
    },
  })
  const outcome = await rerun.rerunService('s1', {
    run: configRun(),
    config: config({ autoHotReload: true }),
    mavenActionAvailable: false,
  })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /热更新没能重新挂上/u)
  assert.deepEqual(runs.devAttach, [], '不重试第二次 attach，失败原因来自宿主本次自动 attach')
  assert.deepEqual(runs.launch, [
    { sessionId: 's1', id: 'cfg_1', mode: 'run', origin: { source: 'services' } },
  ])
})

await check('★ 停止失败：不继续启动（返回可读原因）', async () => {
  resetAll()
  const runs = installRunsFace({ stop: { ok: true, value: { ok: false, reason: 'process already gone' } } })
  const outcome = await rerun.rerunService('s1', { run: configRun(), config: config(), mavenActionAvailable: false })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /process already gone/u)
  assert.deepEqual(runs.launch, [])
})

// ───────────────────────── 桥的能力探测 ─────────────────────────

await check('★ 动作可用性：工作台缺席 / 旧工作台（无动作 API）→ false；有 maven.execute → true', () => {
  resetAll()
  assert.equal(bridge.mavenExecuteActionAvailable(), false, '没装工作台时必须报告不可用（按钮禁用）')
  const oldWorkbench = {
    snapshot: () => ({}),
    subscribe: () => () => undefined,
    selectRunConfig: () => undefined,
    selectRun: () => undefined,
    clearRun: () => undefined,
    reveal: () => ({ ok: true }),
  }
  const offOld = bridge.installWorkbenchBridge(oldWorkbench)
  assert.equal(bridge.mavenExecuteActionAvailable(), false, '旧工作台没有工具动作 API')
  offOld()

  const { service } = fakeWorkbench()
  const off = bridge.installWorkbenchBridge(service)
  assert.equal(bridge.mavenExecuteActionAvailable(), true)
  off()
  assert.equal(bridge.mavenExecuteActionAvailable(), false)
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
