/**
 * 票 05：**Maven 工具动作**的客户端行为回归。
 *
 * 覆盖四件事（都在 `maven-action.ts` 的公开面上验，不渲染组件）：
 *   1. 注册：工作台在时注册 `maven.execute`（id/paneId/mode/title/icon/execute 形状），
 *      工作台缺席 / 旧版工作台时静默 no-op，注销函数只拆自己注册的那个；
 *   2. 执行链：Maven 页「执行」与工具动作**共用** `executeMavenSelection`
 *      （只调 `devtoolsMaven/mavenRun`，不自己拼 argv / 起进程），成功/失败都有
 *      可读结果；工具窗不再订阅执行事件（状态与取消都在构建窗）；
 *   3. **执行成功后的落点（二轮票 05）**：以 `user` 触发请求打开**构建**窗 +
 *      选中这次执行的槽位；**绝不**再 `reveal` 服务窗（旧实现把刚开的构建窗
 *      顶掉，是票 05 修的真机焦点 bug）。失败且没有实例时不开窗（错误走既有通道）。
 *   4. 重跑语义：上下文里的 `runId` 命中执行记录 → 按记录里的 module/goals/profiles
 *      **精确重跑**；记录找不到 → 抛可读错误（**绝不**退回当前选中跑别的配置）；
 *      没有 runId → 跑 Maven 页当前选择；没有选择 → 可读错误。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-build-maven test`（先 tsc 出 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const actionModule = await import('../../.scratch/client/client/maven-action.js')
const remote = await import('../../.scratch/client/client/remote.js')

/**
 * 造一个假 Maven Remote 面，并挂上。
 * @param options - 行为覆盖。
 * @returns 调用记录。
 */
function installFakeMaven(options = {}) {
  const calls = { run: [], executions: [] }
  const face = {
    devtoolsMaven: {
      async mavenRun(sessionId, moduleDir, goals, profiles) {
        calls.run.push({ sessionId, moduleDir, goals: [...goals], profiles: [...profiles] })
        if (options.rejectMavenRun === true) throw new Error('gateway down')
        return options.runResult ?? { ok: true, value: { ok: true, run: { id: 'run_9' } } }
      },
      async mavenExecutions(sessionId) {
        calls.executions.push(sessionId)
        if (options.rejectExecutions === true) throw new Error('gateway down')
        return options.executions ?? { ok: true, value: [] }
      },
    },
  }
  remote.installMavenClient(face)
  return calls
}

/** 每个检查前把模块状态归零。 */
function resetAll() {
  remote.installMavenClient(undefined)
  actionModule.resetMavenActionState()
}

// ───────────────────────── 注册 / 注销 ─────────────────────────

test('★ 工作台在时注册 maven.execute；注销函数移除的是自己注册的那个', () => {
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
  const off = actionModule.installMavenToolAction(workbench)
  assert.equal(registered.length, 1)
  const action = registered[0]
  assert.equal(action.id, 'maven.execute')
  assert.equal(action.paneId, 'maven')
  assert.equal(action.mode, 'run')
  assert.equal(typeof action.title, 'function')
  assert.equal(typeof action.icon, 'function', '图标必须是组件（票 10）')
  assert.equal(typeof action.execute, 'function')
  off()
  assert.equal(registered.length, 0, '注销后动作必须消失（工作台卸载时不残留）')
})

test('★ 工作台缺席 / 旧版工作台（没有 registerToolAction）：静默 no-op，不抛', () => {
  resetAll()
  assert.equal(typeof actionModule.installMavenToolAction(undefined), 'function')
  assert.equal(typeof actionModule.installMavenToolAction({}), 'function')
  assert.equal(typeof actionModule.installMavenToolAction(null), 'function')
  // 返回的注销函数可重复调用。
  actionModule.installMavenToolAction(undefined)()
})

// ───────────────────────── 执行链（面板与动作共用） ─────────────────────────

test('★★ executeMavenSelection：只调 devtoolsMaven/mavenRun（module/goals/profiles 原样）', async () => {
  resetAll()
  const calls = installFakeMaven()
  const outcome = await actionModule.executeMavenSelection('s1', {
    moduleDir: 'order-service',
    goals: ['package', '-DskipTests'],
    profiles: ['dev'],
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.runId, 'run_9')
  assert.deepEqual(calls.run, [
    { sessionId: 's1', moduleDir: 'order-service', goals: ['package', '-DskipTests'], profiles: ['dev'] },
  ])
})

test('★ 执行失败（宿主拒绝 / 网关抛错 / 客户端未连）：带可读原因', async () => {
  resetAll()
  // 宿主拒绝
  installFakeMaven({ runResult: { ok: true, value: { ok: false, reason: 'queue full' } } })
  const refused = await actionModule.executeMavenSelection('s1', { moduleDir: '', goals: ['test'], profiles: [] })
  assert.equal(refused.ok, false)
  // 裸 node 里 locale 没绑定，`t()` 返回 zh 原文（含 `{p1}` 模板）；这里只断言可读原因非空。
  assert.ok((refused.reason ?? '').length > 0, '宿主拒绝必须带可读原因')
  // 网关抛错
  installFakeMaven({ rejectMavenRun: true })
  const thrown = await actionModule.executeMavenSelection('s1', { moduleDir: '', goals: ['test'], profiles: [] })
  assert.equal(thrown.ok, false)
  assert.match(thrown.reason, /gateway down/u)
  // 客户端未连
  remote.installMavenClient(undefined)
  const disconnected = await actionModule.executeMavenSelection('s1', { moduleDir: '', goals: ['test'], profiles: [] })
  assert.equal(disconnected.ok, false)
  assert.ok((disconnected.reason ?? '').length > 0)
})

/**
 * 造一个记录「开窗 / 槽位 / 选中 / reveal」的工作台桩。
 *
 * `reveal` 也一起记录：旧实现（票 05）成功后会调它，本票的回归断言要证明它
 * **不再被调用** —— 改写而不是删除旧断言（旧口径是「成功必须 reveal」，现在
 * 语义改成「成功必须开构建窗、不得 reveal」）。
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
      // 与真实工作台一致：user 触发才开（background 永远 false）。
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

test('★★ 执行成功：以 user 触发开「构建」窗 + 选中这次执行的槽位；绝不再 reveal 服务窗', async () => {
  resetAll()
  // run 记录带 kind/module：槽位键要按 runs `slotKeyOf` 的联合键规则算。
  installFakeMaven({
    runResult: { ok: true, value: { ok: true, run: { id: 'run_9', kind: 'maven', module: 'order-service' } } },
  })
  const { calls, workbench } = installFakeWorkbench()
  const off = actionModule.installMavenToolAction(workbench)
  const outcome = await actionModule.executeMavenSelection('s1', {
    moduleDir: 'm',
    goals: ['package'],
    profiles: [],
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
    [{ sessionId: 's1', paneId: 'build', slotKey: 'maven:order-service:' }],
    '★ 构建窗要选中这次执行的槽位（联合键 kind:module:entryPoint，同 runs routing.slotKeyOf）',
  )
  assert.deepEqual(
    calls.selected,
    [{ sessionId: 's1', runId: 'run_9' }],
    '★ 保留 reveal 的「选中实例」语义：服务窗口晚打开时读到的仍是这次执行',
  )
  assert.deepEqual(
    calls.reveals,
    [],
    '★★ 绝不能再 reveal：那是「去服务窗口看实例」，会把焦点从构建窗拽走（票 05 真机 bug 的回归断言）',
  )
  assert.deepEqual(calls.panes, [], '有 openWindow 时不该再走 openPane 降级（否则重复开窗）')
})

test('★ 槽位键兜底：run 记录缺 kind/module 时按 Maven 控制器的事实算（kind=maven + 本次 moduleDir）', async () => {
  resetAll()
  installFakeMaven() // 默认返回的 run 只有 id（模拟旧宿主/裁剪过的返回）
  const { calls, workbench } = installFakeWorkbench()
  const off = actionModule.installMavenToolAction(workbench)
  await actionModule.executeMavenSelection('s1', { moduleDir: 'order', goals: ['package'], profiles: [] })
  off()
  assert.deepEqual(calls.slots, [{ sessionId: 's1', paneId: 'build', slotKey: 'maven:order:' }])
})

test('★ 旧版工作台（没有 openWindow）：用户动作降级到 openPane(build)；绝不退 reveal', async () => {
  resetAll()
  installFakeMaven()
  const { calls, workbench } = installFakeWorkbench({ withoutOpenWindow: true, withOpenPane: true })
  const off = actionModule.installMavenToolAction(workbench)
  const outcome = await actionModule.executeMavenSelection('s1', {
    moduleDir: 'm',
    goals: ['package'],
    profiles: [],
  })
  off()
  assert.equal(outcome.ok, true)
  assert.deepEqual(calls.panes, ['build'], '旧版工作台退 openPane（它的语义就是「打开并激活」）')
  assert.deepEqual(calls.reveals, [], '降级路径也不能退 reveal（服务窗不是构建输出）')
})

test('★ 没装工作台 / 工作台没有开窗能力：执行照常成功、不抛（静默降级）', async () => {
  resetAll()
  installFakeMaven()
  // 没装工作台。
  const first = await actionModule.executeMavenSelection('s1', { moduleDir: 'm', goals: ['package'], profiles: [] })
  assert.equal(first.ok, true)
  // 装了但只有动作注册表（既没 openWindow 也没 openPane）。
  const { calls, workbench } = installFakeWorkbench({ withoutOpenWindow: true })
  const off = actionModule.installMavenToolAction(workbench)
  const second = await actionModule.executeMavenSelection('s1', { moduleDir: 'm', goals: ['package'], profiles: [] })
  off()
  assert.equal(second.ok, true)
  assert.deepEqual(calls.opened, [])
  assert.deepEqual(calls.panes, [])
  assert.deepEqual(calls.reveals, [])
})

test('★★ 执行失败（没有实例）：不请求开窗、不切槽位', async () => {
  resetAll()
  // 宿主拒绝（Maven 不可解析 / 模块非法等都会走这里：没有实例）。
  installFakeMaven({ runResult: { ok: true, value: { ok: false, reason: 'maven not found' } } })
  const { calls, workbench } = installFakeWorkbench()
  const off = actionModule.installMavenToolAction(workbench)
  const outcome = await actionModule.executeMavenSelection('s1', {
    moduleDir: 'm',
    goals: ['package'],
    profiles: [],
  })
  off()

  assert.equal(outcome.ok, false)
  assert.ok((outcome.reason ?? '').length > 0, '失败必须带可读原因（调用方决定怎么展示）')
  assert.deepEqual(calls.opened, [], '没有实例就没什么可看：不为显示错误而开窗（不新增弹窗/窗口切换）')
  assert.deepEqual(calls.slots, [], '失败不写槽位（没有这次执行可选中）')
  assert.deepEqual(calls.selected, [], '失败不选中实例')
  assert.deepEqual(calls.reveals, [], '失败不 reveal')
})

test('★ 反复执行：每次只请一次开窗，始终是同一个「构建」窗（不堆叠、不打架）', async () => {
  resetAll()
  installFakeMaven({
    runResult: { ok: true, value: { ok: true, run: { id: 'run_9', kind: 'maven', module: 'order' } } },
  })
  const { calls, workbench } = installFakeWorkbench()
  const off = actionModule.installMavenToolAction(workbench)
  for (let index = 0; index < 3; index += 1) {
    await actionModule.executeMavenSelection('s1', { moduleDir: 'order', goals: ['package'], profiles: [] })
  }
  off()
  assert.deepEqual(
    calls.opened,
    [
      { sessionId: 's1', paneId: 'build', trigger: 'user' },
      { sessionId: 's1', paneId: 'build', trigger: 'user' },
      { sessionId: 's1', paneId: 'build', trigger: 'user' },
    ],
    '每次执行只请求一次开窗（不重复请求别的窗口）',
  )
  assert.equal(new Set(calls.opened.map((call) => call.paneId)).size, 1, '始终同一个窗口：重复执行不会堆出第二个页签')
  assert.deepEqual(
    calls.slots.map((call) => call.slotKey),
    ['maven:order:', 'maven:order:', 'maven:order:'],
    '每次把选中槽位指向这次执行（同一槽位 = 幂等；窗口记忆去重由工作台负责）',
  )
  assert.deepEqual(calls.reveals, [])
})

// ───────────────────────── 工具动作的重跑语义 ─────────────────────────

test('★★ 上下文 runId 命中执行记录：按记录精确重跑（module/goals/profiles，不是当前选择）', async () => {
  resetAll()
  const calls = installFakeMaven({
    executions: {
      ok: true,
      value: [
        {
          runId: 'run_7',
          label: 'Maven: order-service [clean package]',
          goals: ['clean', 'package'],
          moduleDir: 'order-service',
          profiles: ['dev'],
          startedAt: 1,
          status: 'running',
        },
      ],
    },
  })
  // 面板当前选择是**另一个**模块/goal —— 重跑不能看它。
  actionModule.setMavenSelection({ moduleDir: 'common', goals: ['test'], profiles: ['prod'] })
  // 工具动作入口（服务窗口重跑 Maven 实例）也走同一条「构建窗」落点。
  const { calls: focus, workbench } = installFakeWorkbench()
  const off = actionModule.installMavenToolAction(workbench)
  await actionModule.executeMavenAction('s1', 'run_7')
  off()
  assert.deepEqual(calls.executions, ['s1'])
  assert.deepEqual(calls.run, [
    { sessionId: 's1', moduleDir: 'order-service', goals: ['clean', 'package'], profiles: ['dev'] },
  ])
  assert.deepEqual(
    focus.opened,
    [{ sessionId: 's1', paneId: 'build', trigger: 'user' }],
    '工具动作 maven.execute 是同一段用户动作：重跑成功也停在构建窗',
  )
  assert.deepEqual(focus.reveals, [], '重跑路径同样不得 reveal')
})

test('★★ 上下文 runId 找不到记录：抛可读错误，绝不退回当前选择去跑别的配置', async () => {
  resetAll()
  const calls = installFakeMaven({ executions: { ok: true, value: [] } })
  actionModule.setMavenSelection({ moduleDir: 'common', goals: ['test'], profiles: [] })
  await assert.rejects(
    () => actionModule.executeMavenAction('s1', 'run_missing'),
    (error) => {
      assert.match(error.message, /Maven/u, '错误要说清是 Maven 执行记录的问题')
      return true
    },
  )
  assert.deepEqual(calls.run, [], '不能悄悄跑当前选择（那会是另一个配置）')
})

test('★ 没有上下文 runId：跑 Maven 页当前选择；没有选择时抛可读错误', async () => {
  resetAll()
  const calls = installFakeMaven()
  await assert.rejects(() => actionModule.executeMavenAction('s1', undefined), /目标/u)
  assert.deepEqual(calls.run, [])

  actionModule.setMavenSelection({ moduleDir: 'order-service', goals: ['package'], profiles: ['dev'] })
  await actionModule.executeMavenAction('s1', undefined)
  assert.deepEqual(calls.run, [
    { sessionId: 's1', moduleDir: 'order-service', goals: ['package'], profiles: ['dev'] },
  ])
})

test('★ 动作 execute 走同一条链：context.runId = undefined 时用选择，失败时 reject（调用方显示原因）', async () => {
  resetAll()
  installFakeMaven({ runResult: { ok: true, value: { ok: false, reason: 'boom' } } })
  actionModule.setMavenSelection({ moduleDir: 'm', goals: ['verify'], profiles: [] })
  const action = actionModule.MAVEN_EXECUTE_TOOL_ACTION
  await assert.rejects(
    () => action.execute({ sessionId: 's1', context: {} }),
    (error) => ((error.message ?? '').length > 0),
    '失败必须 reject 让调用方显示原因（不能静默）',
  )
})

// ───────────────────────── 选择 store ─────────────────────────

test('★ 选择 store：写入后工具动作读得到；相同值保持引用稳定；reset 清空', () => {
  resetAll()
  assert.deepEqual(actionModule.mavenSelectionSnapshot().goals, [])
  const first = actionModule.setMavenSelection({ moduleDir: 'm', goals: ['package'], profiles: ['dev'] })
  assert.equal(actionModule.mavenSelectionSnapshot(), first)
  const again = actionModule.setMavenSelection({ moduleDir: 'm', goals: ['package'], profiles: ['dev'] })
  assert.equal(again, first, '值相同必须引用稳定（别让无意义通知）')
  const changed = actionModule.setMavenSelection({ moduleDir: '', goals: ['install'], profiles: [] })
  assert.notEqual(changed, first)
  actionModule.resetMavenActionState()
  assert.deepEqual(actionModule.mavenSelectionSnapshot().goals, [])
})
