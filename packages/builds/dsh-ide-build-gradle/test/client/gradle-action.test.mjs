/**
 * 票 05：**Gradle 工具动作**（`gradle.execute`）的客户端行为回归。
 *
 * 覆盖四件事（都在 `gradle-action.ts` 的公开面上验，不渲染组件）：
 *   1. 注册：工作台在时注册 `gradle.execute`（id / paneId / mode / title / icon /
 *      execute 形状），工作台缺席 / 旧版工作台时静默 no-op；
 *   2. 执行链：Gradle 页「执行」与工具动作**共用** `executeGradleSelection`
 *      （只调 `devtoolsGradle/gradleRun`，不自己拼 argv / 起进程）；
 *   3. **执行成功后的落点**：以 `user` 触发请求打开**构建**窗 + 选中这次执行的
 *      槽位；失败且没有实例时不开窗（错误走既有通道）；
 *   4. 重跑语义：上下文里的 `runId` 命中一条 Gradle 执行记录 → 按记录里的
 *      project + tasks **精确重跑**；记录找不到 → 抛可读错误（**绝不**退回当前
 *      选中跑别的任务）；没有 runId → 跑 Gradle 页当前选择。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-build-gradle test`（先 tsc 出 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'

// 平台 primitives 在裸 Node 里只有产物、不带传递依赖（clsx）——工具动作的图标是
// 平台图标组件，先把它指到桩，再动态 import 被测模块（同 pane-aria 测试）。
const stubUrl = new URL('./platform-primitives-stub.mjs', import.meta.url).href
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        `    return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true }\n` +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const actionModule = await import('../../.scratch/client/client/gradle-action.js')
const remote = await import('../../.scratch/client/client/remote.js')

/**
 * 造一个假 Gradle Remote 面，并挂上。
 * @param options - 行为覆盖。
 * @returns 调用记录。
 */
function installFakeGradle(options = {}) {
  const calls = { run: [] }
  remote.installGradleClient({
    devtoolsGradle: {
      async gradleRun(sessionId, request) {
        calls.run.push({ sessionId, request })
        if (options.rejectRun === true) throw new Error('gateway down')
        return options.runResult ?? { ok: true, value: { ok: true, run: { id: 'run_9' } } }
      },
    },
  })
  return calls
}

/**
 * 造一个假 runs 列表面（工具动作靠它把 runId 还原成 project + tasks）。
 * @param options - 行为覆盖。
 * @returns 调用记录。
 */
function installFakeRuns(options = {}) {
  const calls = { list: [] }
  actionModule.installGradleRunsList(() => ({
    async list(sessionId) {
      calls.list.push(sessionId)
      if (options.rejectList === true) throw new Error('gateway down')
      return options.list ?? { ok: true, value: [] }
    },
  }))
  return calls
}

/** 每个检查前把模块状态归零。 */
function resetAll() {
  remote.installGradleClient(undefined)
  actionModule.installGradleRunsList(undefined)
  actionModule.resetGradleActionState()
}

/**
 * 一条 Gradle 执行记录（runs 包持久化的 RunRecord 的结构子集）。
 * @param overrides - 覆盖字段。
 * @returns 记录。
 */
function gradleRunRecord(overrides = {}) {
  return {
    id: 'run_7',
    label: 'Gradle: :app bootRun',
    kind: 'gradle',
    mode: 'run',
    module: ':app',
    status: 'running',
    cwd: '',
    argv: ['./gradlew', '--console=plain', '--offline', ':app:bootRun', ':app:test'],
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    origin: { source: 'gradle', label: ':app bootRun' },
    ...overrides,
  }
}

/**
 * 造一个记录「开窗 / 槽位 / 选中 / reveal」的工作台桩。
 * @param options - 覆盖能力（模拟旧版工作台缺 `openWindow`）。
 * @returns 调用记录。
 */
function installFakeWorkbench(options = {}) {
  const calls = { opened: [], slots: [], selected: [], reveals: [], panes: [] }
  const face = {
    registerToolAction: () => () => undefined,
    selectWindowSlot(sessionId, paneId, slotKey) {
      calls.slots.push({ sessionId, paneId, slotKey })
    },
    selectRun(sessionId, runId) {
      calls.selected.push({ sessionId, runId })
    },
    reveal(runId, sessionId) {
      calls.reveals.push({ runId, sessionId })
      return { ok: true }
    },
  }
  if (options.withoutOpenWindow !== true) {
    face.openWindow = (sessionId, paneId, trigger) => {
      calls.opened.push({ sessionId, paneId, trigger })
      return trigger === 'user'
    }
  }
  if (options.withOpenPane === true) {
    face.openPane = (paneId) => {
      calls.panes.push(paneId)
    }
  }
  return { calls, workbench: face }
}

// ───────────────────────── 注册 / 注销 ─────────────────────────

test('★ 工作台在时注册 gradle.execute；注销函数移除的是自己注册的那个', () => {
  resetAll()
  const registered = []
  const workbench = {
    registerToolAction(action) {
      registered.push(action)
      return () => {
        const index = registered.indexOf(action)
        if (index >= 0) registered.splice(index, 1)
      }
    },
  }
  const off = actionModule.installGradleToolAction(workbench)
  assert.equal(registered.length, 1)
  const action = registered[0]
  assert.equal(action.id, 'gradle.execute')
  assert.equal(action.paneId, 'gradle')
  assert.equal(action.mode, 'run')
  assert.equal(typeof action.title, 'function')
  assert.equal(typeof action.icon, 'function', '图标必须是组件（工作台按组件渲染）')
  assert.equal(typeof action.execute, 'function')
  off()
  assert.equal(registered.length, 0, '注销后动作必须消失（工作台卸载时不残留）')
})

test('★ 工作台缺席 / 旧版工作台（没有 registerToolAction）：静默 no-op，不抛', () => {
  resetAll()
  assert.equal(typeof actionModule.installGradleToolAction(undefined), 'function')
  assert.equal(typeof actionModule.installGradleToolAction({}), 'function')
  assert.equal(typeof actionModule.installGradleToolAction(null), 'function')
  actionModule.installGradleToolAction(undefined)()
})

// ───────────────────────── 执行链（面板与动作共用） ─────────────────────────

test('★★ executeGradleSelection：只调 devtoolsGradle/gradleRun（project/tasks 原样）', async () => {
  resetAll()
  const calls = installFakeGradle()
  const outcome = await actionModule.executeGradleSelection('s1', {
    projectPath: ':app',
    tasks: ['bootRun'],
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.runId, 'run_9')
  assert.deepEqual(calls.run, [
    { sessionId: 's1', request: { projectPath: ':app', tasks: ['bootRun'] } },
  ])
})

test('★ 执行失败（宿主拒绝 / 网关抛错 / 客户端未连）：带可读原因', async () => {
  resetAll()
  installFakeGradle({ runResult: { ok: true, value: { ok: false, reason: 'queue full' } } })
  const refused = await actionModule.executeGradleSelection('s1', { projectPath: '', tasks: ['test'] })
  assert.equal(refused.ok, false)
  assert.ok((refused.reason ?? '').length > 0, '宿主拒绝必须带可读原因')

  installFakeGradle({ rejectRun: true })
  const thrown = await actionModule.executeGradleSelection('s1', { projectPath: '', tasks: ['test'] })
  assert.equal(thrown.ok, false)
  assert.match(thrown.reason, /gateway down/u)

  remote.installGradleClient(undefined)
  const disconnected = await actionModule.executeGradleSelection('s1', { projectPath: '', tasks: ['test'] })
  assert.equal(disconnected.ok, false)
  assert.ok((disconnected.reason ?? '').length > 0)
})

test('★★ 执行成功：以 user 触发开「构建」窗 + 选中这次执行的槽位；绝不再 reveal 服务窗', async () => {
  resetAll()
  installFakeGradle({
    runResult: {
      ok: true,
      value: { ok: true, run: { id: 'run_9', kind: 'gradle', module: ':app' } },
    },
  })
  const { calls, workbench } = installFakeWorkbench()
  const off = actionModule.installGradleToolAction(workbench)
  const outcome = await actionModule.executeGradleSelection('s1', {
    projectPath: ':app',
    tasks: ['bootRun'],
  })
  off()

  assert.equal(outcome.ok, true)
  assert.equal(outcome.runId, 'run_9')
  assert.deepEqual(
    calls.opened,
    [{ sessionId: 's1', paneId: 'build', trigger: 'user' }],
    '★ 执行成功要按用户动作请求打开「构建」窗（spec §D / ADR-0011）',
  )
  assert.deepEqual(
    calls.slots,
    [{ sessionId: 's1', paneId: 'build', slotKey: 'gradle::app:' }],
    '★ 构建窗要选中这次执行的槽位（联合键 kind:module:entryPoint，同 runs routing.slotKeyOf）',
  )
  assert.deepEqual(
    calls.selected,
    [{ sessionId: 's1', runId: 'run_9' }],
    '★ 保留 reveal 的「选中实例」语义：服务窗口晚打开时读到的仍是这次执行',
  )
  assert.deepEqual(calls.reveals, [], '绝不能 reveal：那是「去服务窗口看实例」，会把焦点从构建窗拽走')
  assert.deepEqual(calls.panes, [], '有 openWindow 时不该再走 openPane 降级（否则重复开窗）')
})

test('★ 槽位键兜底：run 记录缺 kind/module 时按本次 projectPath 算（kind=gradle）', async () => {
  resetAll()
  installFakeGradle()
  const { calls, workbench } = installFakeWorkbench()
  const off = actionModule.installGradleToolAction(workbench)
  await actionModule.executeGradleSelection('s1', { projectPath: ':app', tasks: ['bootRun'] })
  off()
  assert.deepEqual(calls.slots, [{ sessionId: 's1', paneId: 'build', slotKey: 'gradle::app:' }])
})

test('★ 旧版工作台（没有 openWindow）：用户动作降级到 openPane(build)', async () => {
  resetAll()
  installFakeGradle()
  const { calls, workbench } = installFakeWorkbench({ withoutOpenWindow: true, withOpenPane: true })
  const off = actionModule.installGradleToolAction(workbench)
  await actionModule.executeGradleSelection('s1', { projectPath: ':app', tasks: ['bootRun'] })
  off()
  assert.deepEqual(calls.panes, ['build'], '旧版工作台退 openPane（它的语义就是「打开并激活」）')
  assert.deepEqual(calls.reveals, [], '降级路径也不能退 reveal（服务窗不是构建输出）')
})

test('★ 没装工作台 / 工作台没有开窗能力：执行照常成功、不抛（静默降级）', async () => {
  resetAll()
  installFakeGradle()
  const first = await actionModule.executeGradleSelection('s1', { projectPath: ':app', tasks: ['bootRun'] })
  assert.equal(first.ok, true)
  const { calls, workbench } = installFakeWorkbench({ withoutOpenWindow: true })
  const off = actionModule.installGradleToolAction(workbench)
  const second = await actionModule.executeGradleSelection('s1', { projectPath: ':app', tasks: ['bootRun'] })
  off()
  assert.equal(second.ok, true)
  assert.deepEqual(calls.opened, [])
  assert.deepEqual(calls.panes, [])
  assert.deepEqual(calls.reveals, [])
})

test('★★ 执行失败（没有实例）：不请求开窗、不切槽位', async () => {
  resetAll()
  installFakeGradle({ runResult: { ok: true, value: { ok: false, reason: 'gradle not found' } } })
  const { calls, workbench } = installFakeWorkbench()
  const off = actionModule.installGradleToolAction(workbench)
  const outcome = await actionModule.executeGradleSelection('s1', {
    projectPath: ':app',
    tasks: ['bootRun'],
  })
  off()

  assert.equal(outcome.ok, false)
  assert.ok((outcome.reason ?? '').length > 0, '失败必须带可读原因（调用方决定怎么展示）')
  assert.deepEqual(calls.opened, [], '没有实例就没什么可看：不为显示错误而开窗')
  assert.deepEqual(calls.slots, [], '失败不写槽位（没有这次执行可选中）')
  assert.deepEqual(calls.selected, [], '失败不选中实例')
  assert.deepEqual(calls.reveals, [], '失败不 reveal')
})

// ───────────────────────── 工具动作的重跑语义 ─────────────────────────

test('★★ 上下文 runId 命中执行记录：按记录精确重跑（project/tasks，不是当前选择）', async () => {
  resetAll()
  const runs = installFakeRuns({ list: { ok: true, value: [gradleRunRecord()] } })
  const calls = installFakeGradle({
    runResult: {
      ok: true,
      value: { ok: true, run: { id: 'run_8', kind: 'gradle', module: ':app' } },
    },
  })
  // Gradle 页当前选择是**另一个**项目 / 任务 —— 重跑不能看它。
  actionModule.setGradleSelection({ projectPath: '', tasks: ['clean'] })
  const { calls: focus, workbench } = installFakeWorkbench()
  const off = actionModule.installGradleToolAction(workbench)
  await actionModule.executeGradleAction('s1', 'run_7')
  off()

  assert.deepEqual(runs.list, ['s1'], '按会话读 run 记录（runId 才能还原成 project + tasks）')
  assert.deepEqual(calls.run, [
    { sessionId: 's1', request: { projectPath: ':app', tasks: [':app:bootRun', ':app:test'] } },
  ])
  assert.deepEqual(
    focus.opened,
    [{ sessionId: 's1', paneId: 'build', trigger: 'user' }],
    '工具动作 gradle.execute 是同一段用户动作：重跑成功也停在构建窗',
  )
  assert.deepEqual(focus.reveals, [], '重跑路径同样不得 reveal')
})

test('★★ 上下文 runId 找不到记录：抛可读错误，绝不退回当前选择去跑别的任务', async () => {
  resetAll()
  const runs = installFakeRuns({ list: { ok: true, value: [] } })
  const calls = installFakeGradle()
  actionModule.setGradleSelection({ projectPath: ':app', tasks: ['bootRun'] })
  await assert.rejects(
    () => actionModule.executeGradleAction('s1', 'run_missing'),
    (error) => {
      assert.match(error.message, /Gradle/u, '错误要说清是 Gradle 执行记录的问题')
      return true
    },
  )
  assert.deepEqual(runs.list, ['s1'])
  assert.deepEqual(calls.run, [], '不能悄悄跑当前选择（那会是另一个任务）')
})

test('★ runId 对应的不是 Gradle 执行记录（例如 Maven 来源）：同样按找不到处理', async () => {
  resetAll()
  installFakeRuns({
    list: {
      ok: true,
      value: [gradleRunRecord({ id: 'run_mvn', kind: 'maven', origin: { source: 'maven' } })],
    },
  })
  const calls = installFakeGradle()
  actionModule.setGradleSelection({ projectPath: ':app', tasks: ['bootRun'] })
  await assert.rejects(() => actionModule.executeGradleAction('s1', 'run_mvn'), /Gradle/u)
  assert.deepEqual(calls.run, [])
})

test('★ 读 run 记录失败 / runs 面缺席：runId 视为查不到，给可读错误（不跑别的）', async () => {
  resetAll()
  actionModule.setGradleSelection({ projectPath: ':app', tasks: ['bootRun'] })
  const calls = installFakeGradle()
  await assert.rejects(() => actionModule.executeGradleAction('s1', 'run_7'), /Gradle/u)
  installFakeRuns({ rejectList: true })
  await assert.rejects(() => actionModule.executeGradleAction('s1', 'run_7'), /Gradle/u)
  assert.deepEqual(calls.run, [])
})

test('★ 没有上下文 runId：跑 Gradle 页当前选择；没有选择时抛可读错误', async () => {
  resetAll()
  const calls = installFakeGradle()
  await assert.rejects(() => actionModule.executeGradleAction('s1', undefined), /任务/u)
  assert.deepEqual(calls.run, [])

  actionModule.setGradleSelection({ projectPath: ':app', tasks: ['bootRun'] })
  await actionModule.executeGradleAction('s1', undefined)
  assert.deepEqual(calls.run, [
    { sessionId: 's1', request: { projectPath: ':app', tasks: ['bootRun'] } },
  ])
})

test('★ 动作 execute 走同一条链：context.runId = undefined 时用选择，失败时 reject（调用方显示原因）', async () => {
  resetAll()
  installFakeGradle({ runResult: { ok: true, value: { ok: false, reason: 'boom' } } })
  actionModule.setGradleSelection({ projectPath: ':app', tasks: ['bootRun'] })
  const action = actionModule.GRADLE_EXECUTE_TOOL_ACTION
  await assert.rejects(
    () => action.execute({ sessionId: 's1', context: {} }),
    (error) => (error.message ?? '').length > 0,
    '失败必须 reject 让调用方显示原因（不能静默）',
  )
})

// ───────────────────────── 选择 store ─────────────────────────

test('★ 选择 store：写入后工具动作读得到；相同值保持引用稳定；reset 清空', () => {
  resetAll()
  assert.deepEqual(actionModule.gradleSelectionSnapshot().tasks, [])
  const first = actionModule.setGradleSelection({ projectPath: ':app', tasks: ['bootRun'] })
  assert.equal(actionModule.gradleSelectionSnapshot(), first)
  const again = actionModule.setGradleSelection({ projectPath: ':app', tasks: ['bootRun'] })
  assert.equal(again, first, '值相同必须引用稳定（别让无意义通知）')
  const changed = actionModule.setGradleSelection({ projectPath: '', tasks: ['clean'] })
  assert.notEqual(changed, first)
  actionModule.resetGradleActionState()
  assert.deepEqual(actionModule.gradleSelectionSnapshot().tasks, [])
})
