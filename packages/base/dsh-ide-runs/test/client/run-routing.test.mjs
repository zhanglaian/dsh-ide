/**
 * 票 05 + 二轮票 02/03：**窗口归属 / 触发感知开窗 / 槽位 / 状态点**的客户端回归。
 *
 * 二轮票 02 把路由判据从「kind」改成「**实例来源 + 运行模式**」（spec §C，ADR-0011）。
 * 二轮票 03 把开窗从「首次有内容就开」收紧成（spec §D/§E）：
 *
 *   1. **用户动作**（`routeLaunchedRun`）→ 开窗并激活，并写槽位记忆；
 *   2. **后台刷新**（`syncRouting`：`runs/live` / 配置变化 / 工作台晚加载）→
 *      **永远不开窗、不激活、不写槽位**，只更新页签状态点；
 *   3. **历史 / 已停止实例**只参与列表渲染，不参与开窗 / 激活 / 槽位 / 状态点；
 *   4. 槽位兜底（`groups[0]`）只渲染、绝不落盘。
 *
 * 覆盖：
 *   A. 路由表全组合（来源 × 模式 × 服务成员 × terminal × 有无 configId）——票 02 基线；
 *   B. 核心回归：gutter 启动的 Spring Boot 进运行窗、Maven 工具窗记录进构建窗；
 *   C. 启动路径：`routeLaunchedRun` 以 **user** 触发开窗 + 写槽位；
 *   D. 后台路径：历史 / 停止 / 活着的实例都不会让 `syncRouting` 开窗或写槽位；
 *      唯一例外是「跨 bundle 用户动作」：**首次看到且还活着的** Maven / Gradle 来源
 *      实例（ADR-0011：这两个来源只由对应工具窗 / 工具动作写入）按 user 接住；
 *   E. 状态点：`windowActivityOf` + `notifyPaneStatus` 只在活动变化时通知；
 *   F. 槽位兜底不落盘（纯函数 + 源码守卫）；工作台晚加载时用户动作补开。
 *
 * ⚠️ 这里 import 的是编译产物 `.scratch/client/`（`npm test` 先 tsc 到那里），
 * 和宿主侧 `test/runs.test.mjs` 跑的是同一份 `src/routing.ts` —— 两端不会漂移。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const routing = await import('../../.scratch/client/routing.js')
const runRouting = await import('../../.scratch/client/client/run-routing.js')
const windowSlot = await import('../../.scratch/client/client/window-slot.js')
const membership = await import('../../.scratch/client/client/service-membership.js')
const bridge = await import('../../.scratch/client/client/workbench-bridge.js')
const liveStore = await import('../../.scratch/client/client/live-store.js')
const launchStore = await import('../../.scratch/client/client/launch-store.js')
const remote = await import('../../.scratch/client/client/remote.js')

/**
 * 假 Remote：`launchList` 提供两条配置（一条服务成员一条普通），`live` 是空流
 * ——「启动路径 / 后台路径」的整理单测不需要真的起进程。
 */
const remoteConfigs = [
  { id: 'cfg_plain', name: 'plain', serviceMember: false },
  { id: 'cfg_service', name: 'service', serviceMember: true },
]
remote.installRunsClient({
  runs: {
    launchList: async () => ({ ok: true, value: { configs: remoteConfigs } }),
    live: () => ({
      async *[Symbol.asyncIterator]() {
        // 空流：驱动订阅成功、立刻结束（不覆盖 setLiveRunsForTest 注入的帧）。
      },
      dispose: () => undefined,
    }),
  },
})
// 让「服务成员」判据在路由里可用（ensureLaunchConfigs 是微任务拉取）。
launchStore.ensureLaunchConfigs('s1')
await new Promise((resolve) => setTimeout(resolve, 0))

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
    process.stdout.write(`  ✗ ${name}\n      ${error.stack ?? error.message}\n`)
  }
}

/**
 * 造一条可以参与路由的完整 run 记录。
 * @param overrides - 覆盖字段。
 * @returns run 记录。
 */
function routable(overrides = {}) {
  return {
    id: 'run_route_1',
    label: 'demo',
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
 * 每个检查前把模块状态归零（桥 / 待补开队列 / 活动指纹 / 注入的 live 帧）。
 */
function resetAll() {
  bridge.resetWorkbenchBridge()
  runRouting.resetRunRoutingForTest()
  liveStore.setLiveRunsForTest('s1', [])
  liveStore.setLiveRunsForTest('s2', [])
}

// ───────────────────────── 路由表（spec §C / ADR-0011）─────────────────────────

/** 路由矩阵用的全部来源（含旧记录没有 origin 的形状）。 */
const ORIGINS = [
  undefined,
  { source: 'gutter' },
  { source: 'run-config' },
  { source: 'services' },
  { source: 'ai' },
  { source: 'unknown' },
  { source: 'maven' },
]

/**
 * spec §C 的期望表（测试侧独立实现，故意不 import 被测函数）。
 * @param input - 路由输入。
 * @returns 窗口 id 或 undefined。
 */
function expectedWindow(input) {
  if (input.terminal === true) return undefined
  if (input.serviceMember === true) return 'services'
  if (input.origin?.source === 'maven') return 'build'
  if (input.mode === 'debug') return 'debug'
  return 'run'
}

/**
 * 造一个路由输入（`undefined` 字段由调用方省略，exactOptionalPropertyTypes 风格）。
 * @param overrides - 覆盖字段。
 * @returns 路由输入。
 */
function routeInput(overrides) {
  return {
    mode: 'run',
    ...(overrides.origin === undefined ? {} : { origin: overrides.origin }),
    ...(overrides.configId === undefined ? {} : { configId: overrides.configId }),
    ...(overrides.terminal === undefined ? {} : { terminal: overrides.terminal }),
    ...(overrides.serviceMember === undefined ? {} : { serviceMember: overrides.serviceMember }),
    ...(overrides.mode === undefined ? {} : { mode: overrides.mode }),
  }
}

await check('★ 路由表全组合：来源 × 模式 × 服务成员 × terminal × 有无 configId', () => {
  let combos = 0
  for (const terminal of [false, true]) {
    for (const origin of ORIGINS) {
      // 票 05：落盘模式只有 run / debug（热更新靠 dev 状态表达，不参与路由）。
      for (const mode of ['run', 'debug']) {
        for (const serviceMember of [false, true]) {
          for (const configId of [undefined, 'cfg_route']) {
            const input = routeInput({ terminal, origin, mode, serviceMember, configId })
            assert.equal(
              routing.routeRunWindow(input),
              expectedWindow(input),
              `terminal=${String(terminal)} origin=${origin?.source ?? 'undefined'} mode=${mode} member=${String(serviceMember)} configId=${String(configId)}`,
            )
            combos += 1
          }
        }
      }
    }
  }
  // 2 terminal × 7 来源 × 2 模式 × 2 成员 × 2 configId —— 远超票面要求的 8 组。
  assert.equal(combos, 112, '矩阵必须覆盖全部组合')
})

await check('★ kind 不参与归属：同一来源 + 模式下 5 种 kind 的路由结果一致', () => {
  for (const kind of ['maven', 'gradle', 'node', 'compose', 'custom']) {
    for (const [mode, origin, expected] of [
      ['run', { source: 'gutter' }, 'run'],
      ['debug', { source: 'gutter' }, 'debug'],
      ['run', { source: 'maven' }, 'build'],
    ]) {
      // `kind` 只是记录上的展示/引擎字段；路由输入里没有它，传进来也必须被忽略。
      const input = { kind, mode, origin }
      assert.equal(
        routing.routeRunWindow(input),
        expected,
        `kind=${kind} mode=${mode} origin=${origin.source} 不该被 kind 影响`,
      )
    }
  }
  // 同一条记录只改 kind，归属必须不变（Java 启动即使 kind=maven 也进运行）。
  const base = { id: 'run_kind_only', mode: 'run', origin: { source: 'gutter' }, module: 'app' }
  for (const kind of ['maven', 'custom']) {
    assert.equal(routing.routeOfRun({ ...base, kind }, undefined), 'run', `kind=${kind}`)
  }
})

await check('★ 核心回归：gutter 启动的 Spring Boot（kind=maven, mode=run, origin=gutter）→ 运行窗', () => {
  /**
   * lang-java 对 spring-boot / java-application / maven-goal 记录 `recordKind='maven'`；
   * dev 启动请求也硬编码 `kind:'maven'`。判窗口绝不能看它。
   */
  const springBoot = routable({
    id: 'run_spring_boot',
    kind: 'maven',
    mode: 'run',
    origin: { source: 'gutter' },
    module: 'yudao-server',
    entryPoint: 'cn.iocoder.YudaoServerApplication',
  })
  assert.equal(routing.routeOfRun(springBoot, undefined), 'run', 'Java 启动即使 kind=maven 也进运行窗')
  assert.equal(routing.routeOfRun(springBoot, { id: 'cfg_app' }), 'run', '有运行配置时也一样')
  assert.equal(routing.routeRunWindow({ mode: 'run', origin: { source: 'gutter' } }), 'run')
})

await check('★ 同一条 gutter Spring Boot 记录 mode=debug → 调试窗', () => {
  const debugRun = routable({
    id: 'run_spring_boot_debug',
    kind: 'maven',
    mode: 'debug',
    origin: { source: 'gutter' },
    module: 'yudao-server',
    entryPoint: 'cn.iocoder.YudaoServerApplication',
  })
  assert.equal(routing.routeOfRun(debugRun, undefined), 'debug')
  assert.equal(routing.routeOfRun(debugRun, { id: 'cfg_app' }), 'debug')
})

await check('★ Maven 工具窗记录（kind=maven, origin=maven）→ 构建窗；Java 形状也一样', () => {
  // Maven 工具窗 / `maven.execute` 起出来的实例：没有 configId。
  const mavenGoal = routable({
    id: 'run_maven_goal',
    kind: 'maven',
    mode: 'run',
    origin: { source: 'maven', label: 'order-service package' },
    module: 'order-service',
    entryPoint: 'package',
  })
  assert.equal(routing.routeOfRun(mavenGoal, undefined), 'build')
  // 「Java 形状」的 origin=maven 记录同样进构建：判据是来源，不是 kind。
  assert.equal(routing.routeRunWindow({ kind: 'java-application', mode: 'run', origin: { source: 'maven' } }), 'build')
  assert.equal(routing.routeRunWindow({ mode: 'run', origin: { source: 'maven' }, configId: 'cfg_x' }), 'build')
})

await check('★ 服务成员优先于来源与模式：成员即使 debug / origin=maven 也进服务窗', () => {
  assert.equal(routing.routeRunWindow({ mode: 'debug', origin: { source: 'maven' }, serviceMember: true }), 'services')
  assert.equal(routing.routeRunWindow({ mode: 'debug', origin: { source: 'gutter' }, serviceMember: true }), 'services')
  assert.equal(routing.routeRunWindow({ mode: 'run', origin: { source: 'run-config' }, serviceMember: true }), 'services')
})

await check('★ 普通 run / 带热更新状态的 run 都落运行窗；来源不影响（除 maven）', () => {
  for (const source of ['gutter', 'run-config', 'services', 'ai', 'unknown']) {
    assert.equal(routing.routeRunWindow({ mode: 'run', origin: { source } }), 'run')
    // 票 05：热更新不是模式 —— 有 dev 状态的那条记录仍是 mode:'run'，路由看模式。
    assert.equal(
      routing.routeOfRun(
        routable({ mode: 'run', dev: { phase: 'watching' }, origin: { source } }),
        undefined,
      ),
      'run',
    )
  }
  assert.equal(routing.routeRunWindow({ mode: 'run' }), 'run', '旧记录没有 origin → 运行窗（不是构建）')
})

await check('★ terminal 永远不进底部工具窗（即使成员 / Maven 来源 / debug）', () => {
  for (const origin of ORIGINS) {
    for (const mode of ['run', 'debug']) {
      for (const serviceMember of [false, true]) {
        assert.equal(
          routing.routeRunWindow({ terminal: true, origin, mode, serviceMember, configId: 'cfg_x' }),
          undefined,
          `terminal origin=${origin?.source ?? 'undefined'} mode=${mode} member=${String(serviceMember)}`,
        )
      }
    }
  }
})

// ───────────────────────── 列表不交叉 ─────────────────────────

await check('★ 列表不交叉：每条实例恰好出现在一个窗口的列表里', () => {
  const configs = [
    { id: 'cfg_plain', serviceMember: false },
    { id: 'cfg_debug', serviceMember: false },
    { id: 'cfg_member', serviceMember: true },
  ]
  const runs = [
    // gutter 启动的 Spring Boot（核心回归）→ run
    routable({ id: 'run_gutter_app', kind: 'maven', mode: 'run', origin: { source: 'gutter' }, configId: 'cfg_plain', startedAt: 1 }),
    // gutter 调试启动 → debug
    routable({ id: 'run_gutter_dbg', kind: 'maven', mode: 'debug', origin: { source: 'gutter' }, configId: 'cfg_debug', startedAt: 2 }),
    // Maven 工具窗执行 → build
    routable({ id: 'run_mvn_goal', kind: 'maven', mode: 'run', origin: { source: 'maven' }, module: 'order', startedAt: 3 }),
    // 热更新（dev 状态）→ 仍是 run 记录（票 05：dev 不是模式）
    routable({ id: 'run_dev', kind: 'node', mode: 'run', dev: { phase: 'watching' }, origin: { source: 'run-config' }, startedAt: 4 }),
    // 服务成员的调试启动 → services（成员优先）
    routable({ id: 'run_member_dbg', kind: 'maven', mode: 'debug', origin: { source: 'gutter' }, configId: 'cfg_member', startedAt: 5 }),
    // 终端命令 → 不进任何窗口
    routable({ id: 'run_term', terminal: true, kind: 'maven', mode: 'run', origin: { source: 'maven' }, configId: 'cfg_member', startedAt: 6 }),
    // AI 起的普通 run → run
    routable({ id: 'run_ai', kind: 'custom', mode: 'run', origin: { source: 'ai' }, startedAt: 7 }),
  ]
  const seen = new Map()
  for (const windowId of routing.ROUTED_WINDOW_IDS) {
    for (const run of routing.windowRunsOf(runs, configs, windowId)) {
      assert.equal(seen.has(run.id), false, `${run.id} 同时出现在 ${String(seen.get(run.id))} 与 ${windowId}`)
      seen.set(run.id, windowId)
    }
  }
  // 非终端实例必须且只能落在一个窗口里；终端一条都不出现。
  for (const run of runs.filter((item) => item.terminal !== true)) {
    assert.ok(seen.has(run.id), `${run.id} 必须出现在某个窗口列表里`)
  }
  assert.equal(seen.has('run_term'), false, '终端命令不属于任何底部窗口')
  assert.equal(seen.size, runs.length - 1, '除终端命令外每条实例恰好一次')

  assert.equal(seen.get('run_gutter_app'), 'run', 'gutter 启动的 Spring Boot 必须在运行窗')
  assert.equal(seen.get('run_gutter_dbg'), 'debug')
  assert.equal(seen.get('run_mvn_goal'), 'build', '只有 Maven 来源进构建窗')
  assert.equal(seen.get('run_dev'), 'run')
  assert.equal(seen.get('run_member_dbg'), 'services', '服务成员优先于 debug / 来源')
  assert.equal(seen.get('run_ai'), 'run')

  // 服务窗列表的唯一来源也必须只收服务成员（与上面的路由结果一致）。
  assert.deepEqual(routing.serviceMemberRuns(runs, configs).map((run) => run.id), ['run_member_dbg'])
})

// ───────────────────────── 槽位键 ─────────────────────────

await check('★ 槽位键：config:<id>，否则 kind:module:entryPoint（kind 仍只表达引擎）', () => {
  assert.equal(routing.slotKeyOf({ kind: 'custom', module: 'm', configId: 'cfg_1' }), 'config:cfg_1')
  // Java 运行实例的 kind 恒为 maven，槽位键维持现状（本票不改分组语义）。
  assert.equal(routing.slotKeyOf({ kind: 'maven', module: 'order', entryPoint: 'package' }), 'maven:order:package')
  assert.equal(routing.configIdOfSlot('config:cfg_1'), 'cfg_1')
  assert.equal(routing.configIdOfSlot('maven:order:package'), undefined)
})

await check('★ 槽位选择：记忆命中用它，否则兜底最新槽位（兜底只读、不落盘）', () => {
  const groups = routing.slotGroupsOf(
    [
      routable({ id: 'run_old', configId: 'cfg_a', startedAt: 1 }),
      routable({ id: 'run_new', configId: 'cfg_a', startedAt: 3 }),
      routable({ id: 'run_b', configId: 'cfg_b', startedAt: 2 }),
    ],
    [{ id: 'cfg_a' }, { id: 'cfg_b' }],
    'run',
  )
  // 没有记忆 → 最新启动的槽位（兜底，不写回任何地方）。
  assert.equal(routing.selectedSlotKeyOf(groups, undefined), 'config:cfg_a')
  // 用户选了另一个 → 用记忆值。
  assert.equal(routing.selectedSlotKeyOf(groups, 'config:cfg_b'), 'config:cfg_b')
  // 记忆值已经不在列表里 → 退回兜底（但不改写记忆）。
  assert.equal(routing.selectedSlotKeyOf(groups, 'config:gone'), 'config:cfg_a')
  assert.equal(routing.selectedSlotKeyOf([], 'config:cfg_a'), undefined)
})

// ───────────────────────── 成员切换重路由 ─────────────────────────

await check('★ 成员切换后列表立即重路由：运行窗 ↔ 服务窗，调试窗也一样', () => {
  const run = routable({ id: 'run_cfg_1', configId: 'cfg_1' })
  const debugRun = routable({ id: 'run_cfg_dbg', configId: 'cfg_1', mode: 'debug' })
  const plain = [{ id: 'cfg_1', serviceMember: false }]
  const member = [{ id: 'cfg_1', serviceMember: true }]
  assert.deepEqual(routing.windowRunsOf([run], plain, 'run').map((item) => item.id), ['run_cfg_1'])
  assert.deepEqual(routing.windowRunsOf([debugRun], plain, 'debug').map((item) => item.id), ['run_cfg_dbg'])
  assert.deepEqual(routing.windowRunsOf([run, debugRun], plain, 'services'), [])
  assert.deepEqual(routing.windowRunsOf([run], member, 'run'), [], '加进服务后不再出现在运行窗')
  assert.deepEqual(routing.windowRunsOf([debugRun], member, 'debug'), [], '调试窗也一样')
  assert.deepEqual(routing.windowRunsOf([run, debugRun], member, 'services').map((item) => item.id), [
    'run_cfg_1',
    'run_cfg_dbg',
  ])
})

await check('★ 非成员 / 终端 / 无配置实例不进服务窗', () => {
  const configs = [
    { id: 'cfg_member', serviceMember: true },
    { id: 'cfg_plain', serviceMember: false },
  ]
  const runs = [
    routable({ id: 'run_member', configId: 'cfg_member' }),
    routable({ id: 'run_plain', configId: 'cfg_plain' }),
    routable({ id: 'run_maven', kind: 'maven', module: 'order', origin: { source: 'maven' } }),
    routable({ id: 'run_term', terminal: true, configId: 'cfg_member' }),
  ]
  assert.deepEqual(routing.serviceMemberRuns(runs, configs).map((run) => run.id), ['run_member'])
})

await check('槽位分组：同一配置的两次启动只占一个槽位（构建窗不被运行实例污染）', () => {
  const groups = routing.slotGroupsOf(
    [routable({ id: 'run_old', configId: 'cfg_1', startedAt: 1 }), routable({ id: 'run_new', configId: 'cfg_1', startedAt: 2 })],
    [{ id: 'cfg_1' }],
    'run',
  )
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].runs.map((run) => run.id), ['run_new', 'run_old'])
  // 构建窗只收 origin=maven 的实例：gutter 起的 Java 应用（kind=maven）不能混进来。
  const build = routing.slotGroupsOf(
    [
      routable({ id: 'run_app', kind: 'maven', mode: 'run', origin: { source: 'gutter' } }),
      routable({ id: 'run_goal', kind: 'maven', mode: 'run', origin: { source: 'maven' }, module: 'order', startedAt: 2 }),
    ],
    [],
    'build',
  )
  assert.deepEqual(build.map((group) => group.latest.id), ['run_goal'])
})

// ───────────────────────── 用户动作：启动路径 ─────────────────────────

/** 假工作台：记录 openWindow（含触发原因）/ 槽位记忆 / 状态点通知。 */
function installFakeWorkbench() {
  const opened = []
  const slots = new Map()
  let statusNotifies = 0
  const dispose = bridge.installWorkbenchBridge({
    snapshot: () => ({}),
    subscribe: () => () => undefined,
    selectRunConfig: () => undefined,
    selectRun: () => undefined,
    clearRun: () => undefined,
    reveal: () => ({ ok: true }),
    openPane: (paneId) => {
      opened.push({ paneId, trigger: 'openPane' })
    },
    openWindow: (sessionId, paneId, trigger) => {
      opened.push({ sessionId, paneId, trigger })
      // 与真实工作台一致：只有用户动作会开。
      return trigger === 'user'
    },
    notifyPaneStatus: () => {
      statusNotifies += 1
    },
    windowSlot: (sessionId, paneId) => slots.get(`${sessionId}\u0000${paneId}`),
    selectWindowSlot: (sessionId, paneId, slotKey) => {
      if (slotKey === undefined) slots.delete(`${sessionId}\u0000${paneId}`)
      else slots.set(`${sessionId}\u0000${paneId}`, slotKey)
    },
  })
  return { opened, slots, statusNotifies: () => statusNotifies, dispose }
}

await check('★ routeLaunchedRun：普通启动 → 以 user 触发开「运行」窗 + 写槽位记忆', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    runRouting.routeLaunchedRun('s1', routable({ id: 'run_a', configId: 'cfg_plain' }))
    assert.deepEqual(fake.opened, [{ sessionId: 's1', paneId: 'run', trigger: 'user' }], '普通启动要开运行窗（用户动作）')
    assert.equal(fake.slots.get('s1\u0000run'), 'config:cfg_plain', '槽位记忆按 config:<id> 写')
  } finally {
    fake.dispose()
  }
})

await check('★ routeLaunchedRun：gutter 启动的 Spring Boot 开「运行」窗，绝不开「构建」窗', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    runRouting.routeLaunchedRun(
      's1',
      routable({
        id: 'run_spring_boot',
        kind: 'maven',
        mode: 'run',
        origin: { source: 'gutter' },
        module: 'yudao-server',
        entryPoint: 'cn.iocoder.YudaoServerApplication',
        configId: 'cfg_plain',
      }),
    )
    assert.deepEqual(fake.opened, [{ sessionId: 's1', paneId: 'run', trigger: 'user' }], '核心回归：启动应用必须打开运行窗')
    assert.equal(fake.slots.get('s1\u0000run'), 'config:cfg_plain')
    assert.equal(fake.slots.get('s1\u0000build'), undefined, '构建窗的槽位不能被 app 启动改写')
  } finally {
    fake.dispose()
  }
})

await check('★ routeLaunchedRun：调试启动 → 「调试」窗；Maven 工具窗执行 → 「构建」窗', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    runRouting.routeLaunchedRun('s1', routable({ id: 'run_dbg', mode: 'debug', origin: { source: 'gutter' } }))
    assert.deepEqual(fake.opened, [{ sessionId: 's1', paneId: 'debug', trigger: 'user' }])
    fake.opened.length = 0
    runRouting.routeLaunchedRun(
      's1',
      routable({ id: 'run_mvn', kind: 'maven', module: 'order', origin: { source: 'maven', label: 'order package' } }),
    )
    assert.deepEqual(fake.opened, [{ sessionId: 's1', paneId: 'build', trigger: 'user' }])
    assert.equal(fake.slots.get('s1\u0000build'), 'maven:order:', 'Maven 槽位用联合键')
  } finally {
    fake.dispose()
  }
})

await check('★ routeLaunchedRun：服务成员启动 → 开「服务」窗（服务窗默认不打开，用户动作要开）', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    runRouting.routeLaunchedRun('s1', routable({ id: 'run_svc', configId: 'cfg_service' }))
    assert.deepEqual(fake.opened, [{ sessionId: 's1', paneId: 'services', trigger: 'user' }])
    assert.equal(fake.slots.get('s1\u0000services'), 'config:cfg_service')
  } finally {
    fake.dispose()
  }
})

await check('terminal 实例的启动路径不打开任何窗口', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    runRouting.routeLaunchedRun('s1', routable({ id: 'run_t', terminal: true }))
    assert.deepEqual(fake.opened, [])
  } finally {
    fake.dispose()
  }
})

// ───────────────────────── 后台刷新：不开窗 / 不写槽位 ─────────────────────────

await check('★★ 后台刷新不开窗：历史 / 已停止实例 + 活着的实例都不会触发 openWindow', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    liveStore.setLiveRunsForTest('s1', [
      // 持久化读回的历史实例（早就停了）。
      routable({ id: 'run_history', configId: 'cfg_plain', status: 'stopped', startedAt: 1, endedAt: 2 }),
      // 刚失败的实例：留在列表 + 状态点，但不参与开窗 / 槽位。
      routable({ id: 'run_failed', configId: 'cfg_plain', status: 'failed', startedAt: 3, endedAt: Date.now() }),
      // 活着的实例（后台发现的，例如 Maven 工具窗执行 / AI 起的）。
      routable({ id: 'run_live', configId: 'cfg_plain', status: 'running', startedAt: 4 }),
    ])
    runRouting.syncRouting('s1')
    assert.deepEqual(fake.opened, [], '后台刷新永远不开窗、不激活（spec §D）')
    assert.deepEqual([...fake.slots.keys()], [], '后台刷新不写任何槽位记忆')
    // 状态点：活着的是 running，历史 / 早已停止的不算。
    assert.equal(runRouting.windowActivityOf('s1', 'run'), 'running')
    assert.equal(fake.statusNotifies() >= 1, true, '活动变化要通知页签条重算')
  } finally {
    fake.dispose()
  }
})

await check('★★ 后台刷新不覆盖用户选中的槽位（槽位只由用户动作 / 用户手选写）', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    runRouting.routeLaunchedRun('s1', routable({ id: 'run_user', configId: 'cfg_plain', startedAt: 10 }))
    assert.equal(fake.slots.get('s1\u0000run'), 'config:cfg_plain')
    // 用户手选另一个槽位（显式选择可以写）。
    windowSlot.setWindowSlotKey('s1', 'run', 'config:cfg_chosen')
    // 后台来一帧：另一条实例起来了（如果后台会写槽位，就会把它顶掉）。
    liveStore.setLiveRunsForTest('s1', [
      routable({ id: 'run_bg', configId: 'cfg_plain', status: 'running', startedAt: 11 }),
    ])
    runRouting.syncRouting('s1')
    assert.equal(windowSlot.windowSlotKey('s1', 'run'), 'config:cfg_chosen', '后台刷新不能覆盖用户的选择')
    assert.equal(fake.slots.get('s1\u0000run'), 'config:cfg_chosen')
  } finally {
    fake.dispose()
  }
})

await check('★ 状态点：只在活动变化时通知；全部停止后回到「无活动」', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    liveStore.setLiveRunsForTest('s1', [routable({ id: 'run_live', configId: 'cfg_plain', status: 'running' })])
    runRouting.syncRouting('s1')
    const afterFirst = fake.statusNotifies()
    assert.ok(afterFirst >= 1)
    runRouting.syncRouting('s1')
    assert.equal(fake.statusNotifies(), afterFirst, '同一帧重复刷新不该反复通知')
    liveStore.setLiveRunsForTest('s1', [routable({ id: 'run_live', status: 'stopped', configId: 'cfg_plain' })])
    runRouting.syncRouting('s1')
    assert.ok(fake.statusNotifies() > afterFirst, '活动消失（running → 无）要通知一次')
    assert.equal(runRouting.windowActivityOf('s1', 'run'), undefined)
  } finally {
    fake.dispose()
  }
})

await check('★ windowActivityOf：running / queued / failed（10 分钟内）各有状态；历史不算', () => {
  resetAll()
  liveStore.setLiveRunsForTest('s1', [routable({ id: 'run_run', status: 'running' })])
  assert.equal(runRouting.windowActivityOf('s1', 'run'), 'running')
  liveStore.setLiveRunsForTest('s1', [routable({ id: 'run_q', status: 'queued' })])
  assert.equal(runRouting.windowActivityOf('s1', 'run'), 'running', '排队中也算活动（用户点了启动看得见）')
  liveStore.setLiveRunsForTest('s1', [routable({ id: 'run_f', status: 'failed', startedAt: 1, endedAt: Date.now() })])
  assert.equal(runRouting.windowActivityOf('s1', 'run'), 'failed')
  liveStore.setLiveRunsForTest('s1', [routable({ id: 'run_f_old', status: 'failed', startedAt: 1, endedAt: 1 })])
  assert.equal(runRouting.windowActivityOf('s1', 'run'), undefined, '很久以前失败的历史不亮状态点')
  liveStore.setLiveRunsForTest('s1', [routable({ id: 'run_stopped', status: 'stopped', startedAt: 1, endedAt: 2 })])
  assert.equal(runRouting.windowActivityOf('s1', 'run'), undefined)
  // 服务成员的实例只在服务窗产生活动（列表与状态点同源路由）。
  liveStore.setLiveRunsForTest('s1', [routable({ id: 'run_svc', configId: 'cfg_service', status: 'running' })])
  assert.equal(runRouting.windowActivityOf('s1', 'services'), 'running')
  assert.equal(runRouting.windowActivityOf('s1', 'run'), undefined)
})

await check('★ 工作台晚加载：用户动作的开窗请求会补开（后台仍然永远不开）', () => {
  resetAll()
  liveStore.setLiveRunsForTest('s1', [])
  const driver = runRouting.installRoutingDriver('s1')
  try {
    // 工作台还没装：这次启动的开窗请求挂起（用户意图不能丢）。
    runRouting.routeLaunchedRun('s1', routable({ id: 'run_late', configId: 'cfg_plain' }))
    // 工作台装上 → 驱动补开。
    const fake = installFakeWorkbench()
    try {
      assert.deepEqual(fake.opened, [{ sessionId: 's1', paneId: 'run', trigger: 'user' }])
    } finally {
      fake.dispose()
    }
  } finally {
    driver()
  }
})

await check('★★ 跨 bundle 用户动作：首次出现的 Maven 来源活实例 → user 开构建窗 + 写槽位；刷新不重复', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    liveStore.setLiveRunsForTest('s1', [
      routable({
        id: 'run_mvn_user',
        kind: 'maven',
        module: 'order',
        status: 'running',
        origin: { source: 'maven', label: 'order package' },
        startedAt: 1,
      }),
    ])
    runRouting.syncRouting('s1')
    assert.deepEqual(
      fake.opened,
      [{ sessionId: 's1', paneId: 'build', trigger: 'user' }],
      'Maven 工具窗执行是用户动作（ADR-0011：origin=maven 只由 Maven 工具窗 / maven.execute 写）',
    )
    assert.equal(fake.slots.get('s1\u0000build'), 'maven:order:', '用户动作可以写槽位记忆')
    // 后续状态刷新（同一 run id 再出现）不重复开窗。
    fake.opened.length = 0
    runRouting.syncRouting('s1')
    assert.deepEqual(fake.opened, [], '状态刷新不能重复当成用户动作')
  } finally {
    fake.dispose()
  }
})

await check('★★ 跨 bundle 用户动作也认 Gradle 来源：首次出现的活实例 → user 开构建窗 + 写槽位', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    liveStore.setLiveRunsForTest('s1', [
      routable({
        id: 'run_gradle_user',
        kind: 'gradle',
        module: 'app',
        status: 'running',
        origin: { source: 'gradle', label: 'app bootRun' },
        startedAt: 1,
      }),
    ])
    runRouting.syncRouting('s1')
    assert.deepEqual(
      fake.opened,
      [{ sessionId: 's1', paneId: 'build', trigger: 'user' }],
      'Gradle 工具窗执行也是用户动作（ADR-0011：origin=gradle 只由工具窗 / gradle.execute 写）',
    )
    assert.equal(fake.slots.get('s1\u0000build'), 'gradle:app:', '用户动作可以写槽位记忆（联合键 kind:module:entryPoint）')
    // 后续状态刷新（同一 run id 再出现）不重复开窗。
    fake.opened.length = 0
    runRouting.syncRouting('s1')
    assert.deepEqual(fake.opened, [], '状态刷新不能重复当成用户动作')
  } finally {
    fake.dispose()
  }
})

await check('★ 跨 bundle 用户动作只认构建工具来源：AI / 未知来源的新活实例与历史记录都不开窗', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    liveStore.setLiveRunsForTest('s1', [
      routable({ id: 'run_ai_new', status: 'running', origin: { source: 'ai' }, startedAt: 2 }),
      routable({ id: 'run_unknown', status: 'running', startedAt: 3 }),
      routable({
        id: 'run_mvn_history',
        kind: 'maven',
        module: 'order',
        status: 'stopped',
        origin: { source: 'maven' },
        startedAt: 1,
        endedAt: 2,
      }),
    ])
    runRouting.syncRouting('s1')
    assert.deepEqual(fake.opened, [], 'AI / 未知来源是后台；历史 Maven 记录已停止')
    assert.deepEqual([...fake.slots.keys()], [], '它们也不写槽位')
  } finally {
    fake.dispose()
  }
})

await check('★ 驱动基线：装上驱动前就在跑的 Maven 实例不算新用户动作（切会话不弹窗）', () => {
  resetAll()
  liveStore.setLiveRunsForTest('s1', [
    routable({
      id: 'run_mvn_old',
      kind: 'maven',
      module: 'order',
      status: 'running',
      origin: { source: 'maven' },
      startedAt: 1,
    }),
  ])
  const fake = installFakeWorkbench()
  const driver = runRouting.installRoutingDriver('s1')
  try {
    assert.deepEqual(fake.opened, [], '基线只登记、不开窗（spec §D：打开项目不该自己开窗）')
  } finally {
    driver()
    fake.dispose()
  }
})

await check('★★ 基线空快照也挡得住：第一帧里「本来就在跑」的 Maven 实例不开窗，之后新起的才开', () => {
  resetAll()
  const fake = installFakeWorkbench()
  try {
    // 驱动装上时 live 快照还没来（生产上 `runs/live` 第一帧总是在 subscribe 之后）。
    liveStore.setLiveRunsForTest('s1', [])
    const driver = runRouting.installRoutingDriver('s1')
    try {
      // 第一帧：刷新页面时本来就在跑的那次 Maven 构建（开始时间早于驱动安装）。
      const running = routable({
        id: 'run_mvn_before',
        kind: 'maven',
        module: 'order',
        status: 'running',
        origin: { source: 'maven' },
        startedAt: Date.now() - 60_000,
      })
      liveStore.setLiveRunsForTest('s1', [running])
      runRouting.syncRouting('s1')
      assert.deepEqual(fake.opened, [], '本来就在跑的不能当成刚发生的用户动作')
      assert.deepEqual([...fake.slots.keys()], [], '它也不该写槽位')
      // 之后用户真的点了执行：开始时间晚于驱动安装。
      fake.opened.length = 0
      liveStore.setLiveRunsForTest('s1', [
        running,
        routable({
          id: 'run_mvn_after',
          kind: 'maven',
          module: 'order',
          status: 'running',
          origin: { source: 'maven' },
          startedAt: Date.now() + 1,
        }),
      ])
      runRouting.syncRouting('s1')
      assert.deepEqual(fake.opened, [{ sessionId: 's1', paneId: 'build', trigger: 'user' }], '新起的 Maven 执行仍按用户动作开构建窗')
    } finally {
      driver()
    }
  } finally {
    fake.dispose()
  }
})

// ───────────────────────── 槽位记忆降级 / 源码守卫 ─────────────────────────

await check('★ 工作台缺席时槽位记忆仍可读写（窗口组件不硬依赖工作台）', () => {
  windowSlot.resetWindowSlotsForTest()
  assert.equal(windowSlot.windowSlotKey('s9', 'run'), undefined)
  windowSlot.setWindowSlotKey('s9', 'run', 'config:cfg_9')
  assert.equal(windowSlot.windowSlotKey('s9', 'run'), 'config:cfg_9')
  // 写同一个值不通知（不白重渲染）
  windowSlot.setWindowSlotKey('s9', 'run', 'config:cfg_9')
  windowSlot.setWindowSlotKey('s9', 'run', undefined)
  assert.equal(windowSlot.windowSlotKey('s9', 'run'), undefined)
})

await check('★ 源码守卫（pass3 票 01 重写）：会话页签的选中只由「用户点选」写槽位记忆（兜底不落盘）', () => {
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const source = readFileSync(join(packageRoot, 'src/client/window-panes.tsx'), 'utf8')
  assert.doesNotMatch(
    source,
    /useEffect\([\s\S]{0,600}setWindowSlotKey/,
    '旧实现用 effect 把兜底选中写回记忆（窗口卡在旧页签）—— 这个 effect 必须删除（spec pass3 §D）',
  )
  assert.equal(
    (source.match(/setWindowSlotKey\(sessionId/g) ?? []).length,
    1,
    '槽位记忆只由「用户点选一个会话页签」写入；兜底选中绝不落盘',
  )
  // pass3 票 01：选中规则搬到纯模型 `session-view-model.ts`，组件只负责调用。
  const model = readFileSync(join(packageRoot, 'src/client/session-view-model.ts'), 'utf8')
  assert.match(source, /activeSessionKeyOf\(sessions, stored\)/, '选中规则必须走纯函数 seam')
  /*
   * pass3 评审：页签模型与关闭状态收进四个窗口共用的 hook（`session-tabs.ts`），
   * 窗口组件只调用它 —— 不能再各自 `sessionTabsOf(...)` 拼一套（关闭语义会分叉）。
   *
   * ★ run-failure-and-diagnostics 票 01（spec §4.5）：窗口会话在槽位分组之上叠加了
   *   启动尝试（`windowSessionsOf`），所以 hook 的输入从 `SlotGroup[]` 换成
   *   `WindowSession[]`；关闭语义仍是同一份纯函数（`sessionTabsOfSessions`）。
   */
  assert.match(source, /useSessionTabs\(windowSessions\)/, '窗口组件必须用共享的会话页签 hook')
  const tabs = readFileSync(join(packageRoot, 'src/client/session-tabs.ts'), 'utf8')
  assert.match(
    tabs,
    /sessionTabsOfSessions\(windowSessions, closeKeys\)/,
    '会话页签必须由窗口会话经纯函数生成（共享 hook 里的唯一实现）',
  )
  assert.match(model, /export function activeSessionKeyOf/, '回落规则（记忆 → 最新存活 → 最新页签）必须在纯模型里')
  // 删除断言：旧槽位列表行（含计数 chip）的探针真的从窗口组件里删掉（spec §C）。
  assert.doesNotMatch(
    source,
    /data-runs-window-(rows|slot|slot-count|slot-member)/u,
    '窗口内的槽位列表行与计数 chip 必须整块删除，不许留成隐藏元素',
  )
})

// ───────────────────────── 菜单文案（成员身份） ─────────────────────────

await check('成员菜单：当前不是成员 → 添加到服务；是成员 → 从服务移除', () => {
  assert.equal(membership.membershipActionOf({}), 'add')
  assert.equal(membership.membershipActionOf({ serviceMember: false }), 'add')
  assert.equal(membership.membershipActionOf({ serviceMember: true }), 'remove')
  const addItems = membership.membershipMenuItems({})
  assert.equal(addItems.length, 1)
  assert.equal(addItems[0].id, 'add')
  assert.equal(addItems[0].label, '添加到服务', '未装 locale 时回退中文（t() 的约定）')
  const removeItems = membership.membershipMenuItems({ serviceMember: true })
  assert.equal(removeItems[0].id, 'remove')
  assert.equal(removeItems[0].label, '从服务移除')
})

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
