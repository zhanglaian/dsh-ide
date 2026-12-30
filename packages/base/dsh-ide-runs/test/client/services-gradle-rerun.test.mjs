/**
 * 票 05：**Gradle 来源的运行集成**（runs 包客户端 + 纯路由）的回归。
 *
 * Gradle 执行与 Maven 完全同构：
 *   1. 窗口归属：`origin.source === 'gradle'` → 构建窗（服务成员 / terminal 的优先级不变）；
 *   2. 重跑：没有运行配置的 Gradle 实例 → 先停，再调 `gradle.execute` 工具动作
 *      （动作按上下文 runId 精确重跑同 project + tasks）；
 *   3. 按钮矩阵：只有工具动作注册了才亮「重跑」，否则禁用并说明原因；
 *   4. 来源展示：`origin.gradle` 8 种语言齐全（缺一条那种语言退回中文）。
 *
 * ⚠️ 这里 import 的是编译产物（`.scratch/client/`），与 Maven 重跑测试同一套做法。
 */
import assert from 'node:assert/strict'

const routing = await import('../../.scratch/client/routing.js')
const actions = await import('../../.scratch/client/client/services-actions.js')
const rerun = await import('../../.scratch/client/client/services-rerun.js')
const bridge = await import('../../.scratch/client/client/workbench-bridge.js')
const remote = await import('../../.scratch/client/client/remote.js')
const originLabel = await import('../../.scratch/client/client/origin-label.js')
const locale = await import('../../.scratch/client/client/locale/index.js')
const { runSchema } = await import('../../lib/store.js')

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

/** 造一条 Gradle 来源的运行实例（Gradle 执行没有 configId）。 */
function gradleRun(overrides = {}) {
  return {
    id: 'run_gradle_1',
    label: 'Gradle: :app bootRun',
    kind: 'gradle',
    mode: 'run',
    module: ':app',
    cwd: '',
    argv: ['./gradlew', '--console=plain', ':app:bootRun'],
    status: 'running',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    origin: { source: 'gradle', label: ':app bootRun' },
    ...overrides,
  }
}

/**
 * 假工作台：记录工具动作注册 / 调用与共享上下文写入。
 * @param options - `actions` = listToolActions 返回的动作；`invoke` 覆盖调用行为。
 * @returns 调用记录 + 服务面。
 */
function fakeWorkbench(options = {}) {
  const calls = { selectRun: [], invoke: [], listed: 0 }
  const toolActions = options.actions ?? [
    { id: 'gradle.execute', paneId: 'gradle', mode: 'run', title: () => 'Gradle' },
  ]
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

/**
 * 装一个最小的运行面。
 * @param overrides - 覆盖返回值。
 * @returns 调用记录。
 */
function installRunsFace(overrides = {}) {
  const calls = { stop: [], devDetach: [], launch: [] }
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
      async devDetach(sessionId, runId) {
        calls.devDetach.push({ sessionId, runId })
        return { ok: true, value: { ok: true } }
      },
      async launchRun(sessionId, id, mode, origin) {
        calls.launch.push({ sessionId, id, mode, origin })
        return { ok: true, value: { ok: true, run: { id: 'run_new' } } }
      },
    },
  })
  return calls
}

// ───────────────────────── 落盘 schema ─────────────────────────

await check('★ 落盘 schema 认得 gradle 来源（否则重载后静默丢掉：构建窗与精确重跑都断）', () => {
  const parsed = runSchema.parse(gradleRun())
  assert.equal(parsed.origin?.source, 'gradle', 'origin 枚举漏了 gradle 会被过滤式 schema 剥掉')
  assert.equal(parsed.origin?.label, ':app bootRun')
})

// ───────────────────────── 窗口归属 ─────────────────────────

await check('★★ Gradle 来源 → 构建窗；服务成员 / 调试 / terminal 的优先级与 Maven 一致', () => {
  assert.equal(routing.routeRunWindow({ mode: 'run', origin: { source: 'gradle' } }), 'build')
  assert.equal(
    routing.routeRunWindow({ mode: 'run', origin: { source: 'gradle' }, kind: 'gradle', configId: 'cfg_x' }),
    'build',
    '判据是来源，不是 kind / 有无运行配置',
  )
  assert.equal(routing.routeOfRun(gradleRun(), undefined), 'build')
  assert.equal(
    routing.routeRunWindow({ mode: 'debug', origin: { source: 'gradle' }, serviceMember: true }),
    'services',
    '服务成员优先于来源',
  )
  assert.equal(
    routing.routeRunWindow({ mode: 'debug', origin: { source: 'gradle' } }),
    'build',
    'Gradle 来源在模式之前（与 Maven 一致）',
  )
  assert.equal(routing.routeRunWindow({ terminal: true, mode: 'run', origin: { source: 'gradle' } }), undefined)
  // Maven 原有行为不能变。
  assert.equal(routing.routeRunWindow({ mode: 'run', origin: { source: 'maven' } }), 'build')
})

// ───────────────────────── 来源展示（8 语言） ─────────────────────────

await check('★ Gradle 来源：本地化名称 + label 只作补充；8 种语言都有 origin.gradle', () => {
  assert.equal(originLabel.originChipOf({ source: 'gradle' }), 'Gradle 工具窗')
  assert.equal(
    originLabel.originDetailOf({ source: 'gradle', label: ':app bootRun' }),
    'Gradle 工具窗 · :app bootRun',
  )
  assert.equal(locale.zh['origin.gradle'], 'Gradle 工具窗')
  assert.equal(locale.en['origin.gradle'], 'Gradle tool window')
  assert.equal(locale.EXTRA_LOCALES.length, 6)
  for (const [language, dictionary] of locale.EXTRA_LOCALES) {
    assert.equal(typeof dictionary['origin.gradle'], 'string', `${language} 缺 origin.gradle`)
    assert.ok(dictionary['origin.gradle'].trim().length > 0, `${language} 的 origin.gradle 不能为空`)
  }
  // 重跑相关的禁用原因也必须 8 语言齐全（缺一条那种语言会退回中文）。
  for (const key of ['svc.act.gradleStopOnly', 'svc.act.gradleRerunUnavailable']) {
    assert.equal(typeof locale.zh[key], 'string')
    assert.equal(typeof locale.en[key], 'string')
    for (const [language, dictionary] of locale.EXTRA_LOCALES) {
      assert.equal(typeof dictionary[key], 'string', `${language} 缺 ${key}`)
    }
  }
  // 中文仓库的旧来源文案不能被覆盖。
  assert.equal(locale.zh['origin.maven'], 'Maven 工具窗')
})

// ───────────────────────── 按钮矩阵 ─────────────────────────

await check('★★ Gradle 来源：动作可用 → 只能停止 + 重跑；不可用 → 重跑禁用并给 Gradle 专属原因', () => {
  const run = gradleRun()
  const ready = actions.servicesActionsOf({ run, config: undefined, gradleActionAvailable: true })
  assert.equal(ready.canRun, false, 'Gradle 执行没有运行配置，不该出现假的运行按钮')
  assert.equal(ready.canDebug, false, 'Gradle 执行绝不能出现假调试按钮')
  assert.equal(ready.canStop, true)
  assert.equal(ready.canRerun, true, 'Gradle 来源可以经工具动作重跑')
  assert.equal(ready.rerunReason, undefined)

  const missing = actions.servicesActionsOf({ run, config: undefined, gradleActionAvailable: false })
  assert.equal(missing.canRerun, false, '工具动作不在时不能假装能重跑')
  assert.match(missing.rerunReason, /Gradle/u, '原因必须说清是 Gradle 动作未注册')
  assert.doesNotMatch(missing.rerunReason, /Maven/u, '不能拿 Maven 的文案糊弄 Gradle 实例')
  assert.equal(missing.canStop, true, '动作不在也仍然可以停止')
})

await check('★ Maven 来源的矩阵保持原行为（不受 gradleActionAvailable 影响）', () => {
  const mavenRun = gradleRun({ id: 'run_maven_1', kind: 'maven', origin: { source: 'maven' } })
  const ready = actions.servicesActionsOf({ run: mavenRun, config: undefined, mavenActionAvailable: true })
  assert.equal(ready.canRerun, true)
  const missing = actions.servicesActionsOf({ run: mavenRun, config: undefined, mavenActionAvailable: false })
  assert.equal(missing.canRerun, false)
  assert.match(missing.rerunReason, /Maven/u)
})

// ───────────────────────── 重跑计划 ─────────────────────────

await check('★★ 计划矩阵：Gradle → kind=gradle；动作缺失 → none + 可读原因', () => {
  assert.deepEqual(
    rerun.rerunPlanOf({ run: gradleRun(), config: undefined, gradleActionAvailable: true }),
    { kind: 'gradle', runId: 'run_gradle_1' },
  )
  const unavailable = rerun.rerunPlanOf({
    run: gradleRun(),
    config: undefined,
    gradleActionAvailable: false,
  })
  assert.equal(unavailable.kind, 'none')
  assert.match(unavailable.reason, /Gradle/u)
  // Maven 计划保持原样。
  const maven = rerun.rerunPlanOf({
    run: gradleRun({ kind: 'maven', origin: { source: 'maven' } }),
    config: undefined,
    mavenActionAvailable: true,
  })
  assert.deepEqual(maven, { kind: 'maven', runId: 'run_gradle_1' })
})

// ───────────────────────── 执行 ─────────────────────────

await check('★★ Gradle 重跑：先停旧实例，再调 gradle.execute；调用前把实例写进共享上下文', async () => {
  resetAll()
  const runs = installRunsFace()
  const { calls, service } = fakeWorkbench()
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', {
    run: gradleRun(),
    gradleActionAvailable: true,
  })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(runs.stop, [{ sessionId: 's1', id: 'run_gradle_1' }], '重跑前必须停掉旧实例')
  assert.deepEqual(
    calls.selectRun,
    [{ sessionId: 's1', runId: 'run_gradle_1' }],
    '调用动作前必须把实例写进上下文（动作按 runId 精确重跑）',
  )
  assert.deepEqual(calls.invoke, [{ actionId: 'gradle.execute', sessionId: 's1' }], '必须调 Gradle 工具动作')
  assert.deepEqual(runs.launch, [], 'Gradle 重跑不能走运行配置启动路径')
})

await check('★ Gradle 重跑：实例已结束（非 live）→ 不停，直接调动作', async () => {
  resetAll()
  const runs = installRunsFace()
  const { calls, service } = fakeWorkbench()
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', {
    run: gradleRun({ status: 'stopped' }),
    gradleActionAvailable: true,
  })
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(runs.stop, [])
  assert.deepEqual(calls.invoke, [{ actionId: 'gradle.execute', sessionId: 's1' }])
})

await check('★ 动作抛错（例如执行记录丢失）→ 可读原因返回，面板显示 notice（不静默）', async () => {
  resetAll()
  installRunsFace()
  const { service } = fakeWorkbench({
    invoke: async () => {
      throw new Error('找不到这条 Gradle 执行的记录')
    },
  })
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', {
    run: gradleRun({ status: 'stopped' }),
    gradleActionAvailable: true,
  })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /找不到这条 Gradle 执行的记录/u)
})

await check('★★ 计划 none（Gradle 动作未注册）：不停止、不调动作 —— 只返回禁用原因', async () => {
  resetAll()
  const runs = installRunsFace()
  const { calls, service } = fakeWorkbench()
  bridge.installWorkbenchBridge(service)
  const outcome = await rerun.rerunService('s1', {
    run: gradleRun(),
    gradleActionAvailable: false,
  })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /Gradle/u)
  assert.deepEqual(runs.stop, [], '不能先停再发现不能重跑')
  assert.deepEqual(calls.invoke, [])
})

// ───────────────────────── 动作 id 映射 ─────────────────────────

await check('★★ 工具动作 id 按来源查：maven → maven.execute，gradle → gradle.execute', () => {
  resetAll()
  assert.equal(bridge.executeActionIdOf('maven'), 'maven.execute')
  assert.equal(bridge.executeActionIdOf('gradle'), 'gradle.execute')
  assert.equal(bridge.executeActionAvailable('gradle'), false, '没装工作台时必须报告不可用')

  const onlyGradle = fakeWorkbench()
  const off = bridge.installWorkbenchBridge(onlyGradle.service)
  assert.equal(bridge.executeActionAvailable('gradle'), true)
  assert.equal(bridge.executeActionAvailable('maven'), false, 'Gradle 的动作不能冒充 Maven 的')
  assert.equal(bridge.mavenExecuteActionAvailable(), false, 'Maven 行为保持不变')
  off()

  const onlyMaven = fakeWorkbench({
    actions: [{ id: 'maven.execute', paneId: 'maven', mode: 'run', title: () => 'Maven' }],
  })
  const offMaven = bridge.installWorkbenchBridge(onlyMaven.service)
  assert.equal(bridge.mavenExecuteActionAvailable(), true, 'Maven 行为保持不变')
  assert.equal(bridge.executeActionAvailable('gradle'), false)
  offMaven()
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
