/**
 * 票 08：**热更新从「启动方式」变成「run 上的能力」** —— runs 侧接线的回归。
 *
 * 这一层的失败方式全是静默的（和仓库其它客户端/端点回归同一理由）：
 *
 * - pid 没从 `RunInstance` 透传到 `DevProcessHandle` → 语言插件永远回 `missing-pid`，
 *   状态条只能显示"开启失败"，而真正的原因在宿主；
 * - `DevRunRequest.mode` 没被宿主转进记录 → 调试启动落成 `run`，重启后调试身份消失；
 * - `devAttach` 不按 runId 找实例 / 不校验进程是否活着 → attach 到一条已经死掉的 run；
 * - attach 失败却写了 `record.dev` → 状态条显示"热更新 ON"，用户被骗；
 * - `devDetach` 走成 `devStop` → 关热更新把用户的进程一起杀了。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-runs test`
 */
import assert from 'node:assert/strict'

const { RunsService } = await import('../lib/service.js')
const { FailureDiagnosticsOverlay } = await import('../lib/diagnostics/failure-overlay.js')
const { devProcessHandle } = await import('../lib/dev/host.js')
const { javaHost } = await import('./fixtures/java-language.mjs')

let passed = 0
let failed = 0

/**
 * 跑一条异步断言。
 * @param {string} name - 断言名。
 * @param {() => Promise<unknown>} fn - 断言体。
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

/** 一份「正在跑」的 run 记录（普通 java run，带 pid / 配置 / 模式）。 */
function runRecord(overrides = {}) {
  return {
    id: 'run_1',
    label: 'OrderServiceApplication',
    kind: 'maven',
    mode: 'run',
    module: 'order-service',
    entryPoint: 'com.shop.A',
    argv: ['/jdk/bin/java', '@/tmp/dsh.args'],
    cwd: 'D:/w/order-service',
    status: 'running',
    pid: 4242,
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    configId: 'cfg_1',
    ...overrides,
  }
}

/**
 * 假 `RunInstance`：只实现 `devProcessHandle` / `service.devAttach` 真正用到的面。
 * @param record - 记录覆盖。
 */
function fakeInstance(record = {}) {
  const patches = []
  const instance = {
    record: runRecord(record),
    live: true,
    settled: false,
    logCursor: 0,
    snapshot() {
      return { ...this.record }
    },
    readLogs(offset) {
      return { text: '', cursor: offset, lossy: false }
    },
    patchDev(state) {
      patches.push(state)
      this.record = { ...this.record, dev: state }
    },
    clearDev() {
      if (this.record.dev === undefined) return false
      const { dev: _dev, ...rest } = this.record
      this.record = rest
      return true
    },
    onChange() {
      return () => undefined
    },
    onSettle() {
      return () => undefined
    },
  }
  return { instance, patches }
}

/** 计划（`loop.prepare` 的返回值；devAttach 只透传）。 */
function fakePlan(overrides = {}) {
  return {
    label: 'OrderServiceApplication',
    bootModule: 'order-service',
    mainClass: 'com.shop.A',
    modules: [],
    systemJars: [],
    classpathEntries: [],
    debugPort: 5005,
    javaPath: '/jdk/bin/java',
    devtools: false,
    strategy: 'jdi',
    warnings: [],
    ...overrides,
  }
}

/**
 * 造一个最小可用的 RunsService 假实例（只走 dev 相关原型方法）。
 *
 * @param options - `{ instance, config, loop, attachResult, detachResult, stateOf }`。
 */
function fakeService(options = {}) {
  const calls = { prepare: [], attach: [], detach: [], reload: [], started: [], plain: [], devStart: [] }
  const { instance } = options.instance === undefined ? fakeInstance() : options.instance
  const loop = {
    prepare: async (request) => {
      calls.prepare.push(request)
      return fakePlan()
    },
    async attach(runId, handle, plan, attachOptions) {
      calls.attach.push({ runId, handle, plan, options: attachOptions })
      return options.attachResult ?? { ok: true, state: { runId, phase: 'starting' } }
    },
    detach(runId) {
      calls.detach.push(runId)
      return options.detachResult ?? { ok: true }
    },
    stateOf(runId) {
      return options.stateOf?.(runId)
    },
    async reload(runId) {
      calls.reload.push(runId)
      return { ok: true }
    },
    state() {
      return options.legacyState ?? null
    },
    dispose() {},
  }
  const service = {
    config: { devEnabled: true, logMaxBytes: 0, logSpillBytes: 0, graceMs: 1000, maxConcurrentRuns: 2, middlewareReadyMs: 1000 },
    ctx: {},
    log: { info() {}, warn() {}, debug() {} },
    calls,
    devLoops: new Map(),
    domain: javaHost({
      devLoop: {
        id: 'jvm',
        label: 'JVM reload',
        runTypes: ['spring-boot', 'java-application'],
        strategies: ['hotswap', 'restart'],
        create: () => loop,
      },
    }),
    launch: {
      find: (root, id) => (id === 'cfg_1' ? { id: 'cfg_1', name: 'OrderServiceApplication' } : undefined),
    },
    registry: {
      get: (id) => (id === instance.record.id ? instance : undefined),
      clearDev: (id) => (id === instance.record.id && instance.clearDev() ? instance.snapshot() : undefined),
      async startReplacing(_ctx, request) {
        calls.started.push(request)
        return { ok: true, run: { ...runRecord(), id: 'run_new', ...request } }
      },
    },
    // 票 11：dev loop 创建前要解析构建端口；这些用例不关心构建工具 → 没有端口。
    resolveBuildPortFor: async () => undefined,
    devLoopFor: RunsService.prototype.devLoopFor,
    devLoopKey: RunsService.prototype.devLoopKey,
    devRuntimeHost: RunsService.prototype.devRuntimeHost,
    attachRequestOf: RunsService.prototype.attachRequestOf,
    devAttach: RunsService.prototype.devAttach,
    devDetach: RunsService.prototype.devDetach,
    devStatus: RunsService.prototype.devStatus,
    devReload: RunsService.prototype.devReload,
    startRunForDev: RunsService.prototype.startRunForDev,
    startDev: RunsService.prototype.startDev,
    startPlainJava: RunsService.prototype.startPlainJava,
    // 票 02：成功启动要清掉失败诊断 overlay（真实类，假服务显式接上）。
    lastFailureDiagnostics: new FailureDiagnosticsOverlay(),
    recordFailureDiagnostics: RunsService.prototype.recordFailureDiagnostics,
    clearFailureDiagnostics: RunsService.prototype.clearFailureDiagnostics,
    refusedLaunch: RunsService.prototype.refusedLaunch,
    defaults: RunsService.prototype.defaults,
    // 票 13：启动后后台补 pid（这里没有真实 jcmd，stub 掉；反查本身在
    // test/recovery-pid.test.mjs 里用假执行器覆盖）。
    async backfillPidAfterStart() {},
    async workspaceToolchainFor() {
      return { project: { config: {} }, workspace: { registry: { get: () => undefined, list: () => [] }, resolved: {} } }
    },
    environmentOf() {
      return {}
    },
  }
  return { service, calls, loop, instance }
}

const scope = { workspaceRoot: 'D:/w' }

// ───────────────────── 1. pid 通道 ─────────────────────

await check('★ pid 通道：DevProcessHandle 透传 RunInstance.record.pid（attach 的 jcmd 靠它）', () => {
  const { instance } = fakeInstance()
  const handle = devProcessHandle(instance, {}, { stop: async () => ({ ok: true }) })
  assert.equal(handle.pid, 4242, 'record.pid 必须原样透传')
  handle.patchDev({ runId: 'run_1', label: 'x', bootModule: '', mainClass: 'A', phase: 'watching', strategy: 'jdi', debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 }, watchedModules: [], warnings: [] })
  assert.equal(instance.record.dev?.phase, 'watching', 'patchDev 仍然走实例')
})

await check('★ pid 通道：没有 pid 时透传 undefined（语言插件据此回 missing-pid，而不是猜）', () => {
  const { instance } = fakeInstance({ pid: undefined })
  const handle = devProcessHandle(instance, {}, { stop: async () => ({ ok: true }) })
  assert.equal(handle.pid, undefined)
})

// ───────────────────── 2. 模式（mode）通道 ─────────────────────

await check('★ mode 通道：DevRunRequest.mode 进宿主记录（调试身份不再恒为 run）', async () => {
  const { service, calls } = fakeService()
  await service.startRunForDev('D:/w', {
    label: 'debug: OrderServiceApplication',
    kind: 'maven',
    module: 'order-service',
    entryPoint: 'com.shop.A',
    argv: ['/jdk/bin/java', '@/tmp/dsh-debug.args'],
    cwd: '',
    raw: true,
    debug: true,
    mode: 'debug',
  })
  assert.equal(calls.started.length, 1)
  assert.equal(calls.started[0].mode, 'debug', '调试启动的替代进程必须保住 debug 身份')
})

await check('★ mode 通道：缺省仍是 run（旧插件不传也不会造出非法模式）', async () => {
  const { service, calls } = fakeService()
  await service.startRunForDev('D:/w', {
    label: 'run: OrderServiceApplication',
    kind: 'maven',
    module: 'order-service',
    entryPoint: 'com.shop.A',
    argv: ['/jdk/bin/java', '@/tmp/dsh.args'],
    cwd: '',
    raw: true,
  })
  assert.equal(calls.started[0].mode, 'run')
})

await check('★ mode 通道：startDev / startPlainJava 把运行配置 id 进启动留档（attach 重启落回同槽位）', async () => {
  const { service, calls } = fakeService()
  const loop = { start: async (request, options) => (calls.devStart.push({ request, options }), { ok: true }), startPlain: async (request, options) => (calls.plain.push({ request, options }), { ok: true }), dispose() {} }
  service.devLoops = new Map()
  service.domain = javaHost({
    devLoop: { id: 'jvm', label: 'JVM reload', runTypes: ['spring-boot'], strategies: ['hotswap'], create: () => loop },
  })
  const request = { label: 'App', kind: 'maven', module: 'order-service', entryPoint: 'com.shop.A', cwd: '' }
  await service.startDev('D:/w', service.domain.devLoop('jvm'), request, 'cfg_1')
  await service.startPlainJava('D:/w', service.domain.devLoop('jvm'), request, 'cfg_1')
  assert.deepEqual(calls.devStart[0].options, { configId: 'cfg_1' })
  assert.deepEqual(calls.plain[0].options, { configId: 'cfg_1' })
})

// ───────────────────── 3. devAttach ─────────────────────

await check('★★ devAttach：按 runId attach 到已有进程（带 pid / configId / mode），不启动新进程', async () => {
  const made = fakeInstance({ mode: 'debug' })
  const { service, calls } = fakeService({ instance: made })
  const result = await service.devAttach(scope, 'run_1')
  assert.equal(result.ok, true, result.reason)
  assert.equal(calls.started.length, 0, 'attach 不能启动进程')
  assert.equal(calls.prepare.length, 1, 'attach 要先按启动身份准备计划')
  // 计划身份：label 取运行配置名、module / 主类取记录（否则语言插件会拒绝"身份不一致"）。
  assert.deepEqual(calls.prepare[0], {
    label: 'OrderServiceApplication',
    kind: 'maven',
    module: 'order-service',
    entryPoint: 'com.shop.A',
    cwd: 'order-service',
  })
  assert.equal(calls.attach.length, 1)
  const attached = calls.attach[0]
  assert.equal(attached.runId, 'run_1')
  assert.equal(attached.handle.runId, 'run_1')
  assert.equal(attached.handle.pid, 4242, 'handle 必须带 pid（jcmd 开 JDWP 用）')
  assert.deepEqual(attached.options, { configId: 'cfg_1', pid: 4242, mode: 'debug' }, 'attach 选项要带配置 / pid / 模式')
  // 语言插件（真实实现）会自己 patchDev；这里 fake 不 patch，服务层兜底保证 record.dev 存在。
  assert.equal(made.instance.record.dev?.phase, 'starting', 'attach 成功必须留下 record.dev（runs/live 据此推送）')
})

await check('★★ devAttach：宿主重启接管的 run（盘上有 record.dev）→ 把落盘启动身份作为 adopt 证据交给语言插件', async () => {
  /*
   * 宿主重启后的真实形态：进程还活着、`record.dev` 还在盘上（由语言插件在
   * attach 时写进去），但语言插件内存里的启动留档没了。runs 侧只能提供**落盘
   * 事实**：dev 里的身份字段 + 真实 argv + 启动 JDWP 端口，由插件校验后重建留档。
   */
  const devState = {
    runId: 'run_1',
    label: 'OrderServiceApplication',
    bootModule: 'order-service',
    mainClass: 'com.shop.A',
    phase: 'watching',
    strategy: 'jdi',
    debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5011 },
    watchedModules: [],
    warnings: [],
  }
  const made = fakeInstance({ dev: devState })
  const { service, calls } = fakeService({ instance: made })
  const result = await service.devAttach(scope, 'run_1')
  assert.equal(result.ok, true, result.reason)
  const attached = calls.attach[0]
  assert.deepEqual(
    attached.options.adopt,
    {
      bootModule: 'order-service',
      mainClass: 'com.shop.A',
      label: 'OrderServiceApplication',
      argv: ['/jdk/bin/java', '@/tmp/dsh.args'],
      debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5011 },
    },
    '证据必须来自落盘的 dev 身份 + 真实 argv（调用方不现算，也不猜）',
  )
  // 接管证据不改变原有 attach 选项。
  assert.equal(attached.options.configId, 'cfg_1')
  assert.equal(attached.options.pid, 4242)
  assert.equal(attached.options.mode, 'run')
})

await check('★ devAttach：没有 record.dev（不是热更新 run）→ 不带 adopt，仍由插件明确拒绝', async () => {
  const made = fakeInstance()
  const { service, calls } = fakeService({ instance: made })
  await service.devAttach(scope, 'run_1')
  assert.equal(calls.attach.length, 1)
  assert.equal('adopt' in calls.attach[0].options, false, '没有落盘身份就不能给接管证据')
})

await check('★★ devAttach：失败不伪造状态 —— 不写 record.dev、进程仍在', async () => {
  const made = fakeInstance()
  const { service } = fakeService({
    instance: made,
    attachResult: {
      ok: false,
      code: 'missing-pid',
      reason: 'Hot reload could not be enabled: the process has no pid. The process is still running; hot reload stays off.',
    },
  })
  const result = await service.devAttach(scope, 'run_1')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'missing-pid', '稳定失败码要原样透出（状态条据此分类）')
  assert.match(result.reason, /still running/u)
  assert.equal(made.instance.record.dev, undefined, '失败绝不能留下"已开启"状态')
  assert.equal(made.patches.length, 0)
})

await check('★ devAttach：run 不存在 / 已停止 / 没 attach 实现 → 明确拒绝', async () => {
  const dead = fakeInstance()
  dead.instance.live = false
  const deadMade = { instance: dead.instance, patches: dead.patches }
  assert.match((await fakeService({ instance: deadMade }).service.devAttach(scope, 'run_1')).reason, /not running/u)

  const missing = await fakeService().service.devAttach(scope, 'run_missing')
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /no live run/u)

  const noAttach = fakeService()
  noAttach.service.domain = javaHost({
    devLoop: { id: 'jvm', label: 'JVM reload', runTypes: ['spring-boot'], strategies: ['hotswap'], create: () => ({ prepare: async () => fakePlan(), dispose() {} }) },
  })
  const unsupported = await noAttach.service.devAttach(scope, 'run_1')
  assert.equal(unsupported.ok, false)
  assert.match(unsupported.reason, /cannot attach/u)
})

// ───────────────────── 4. devDetach ─────────────────────

await check('★★ devDetach：只摘能力 —— 调 detach、清 record.dev，不碰 devStop / 进程', async () => {
  const made = fakeInstance({ dev: { runId: 'run_1', phase: 'watching' } })
  const { service, calls } = fakeService({ instance: made })
  const result = await service.devDetach(scope, 'run_1')
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(calls.detach, ['run_1'])
  assert.equal(made.instance.record.dev, undefined, '关闭后 record.dev 必须整个摘掉（D5：有无 dev 状态就是开没开）')
  assert.equal(made.instance.live, true, '关闭热更新不能杀进程')
})

await check('★ devDetach：语言插件已不认得会话但记录里还有状态 → 清干净并按幂等成功', async () => {
  const made = fakeInstance({ dev: { runId: 'run_1', phase: 'watching' } })
  const { service } = fakeService({
    instance: made,
    detachResult: { ok: false, reason: 'Hot reload is not attached to run run_1.' },
  })
  const result = await service.devDetach(scope, 'run_1')
  assert.equal(result.ok, true, '动作目标（关掉）已经达成')
  assert.equal(made.instance.record.dev, undefined)
})

await check('★ devDetach：既没会话也没状态 → 原样返回失败原因（不假装成功）', async () => {
  const { service } = fakeService({ detachResult: { ok: false, reason: 'Hot reload is not attached to run run_1.' } })
  const result = await service.devDetach(scope, 'run_1')
  assert.equal(result.ok, false)
  assert.match(result.reason, /not attached/u)
})

// ───────────────────── 5. devStatus / devReload 按 run ─────────────────────

await check('★ devStatus(runId)：只认真实挂着的会话；没挂返回 null（不拿历史 record.dev 冒充）', async () => {
  const state = { runId: 'run_1', label: 'x', bootModule: '', mainClass: 'A', phase: 'watching', strategy: 'jdi', debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 }, watchedModules: [], warnings: [] }
  const withSession = fakeService({ stateOf: (runId) => (runId === 'run_1' ? state : undefined) })
  assert.equal(await withSession.service.devStatus(scope, 'run_1'), state)
  assert.equal(await withSession.service.devStatus(scope, 'run_2'), null)

  // 旧口径（无 runId）仍返回工作区级状态（旧客户端兼容）。
  const legacy = fakeService({ legacyState: state })
  assert.equal(await legacy.service.devStatus(scope), state)
})

await check('★ devReload(runId)：指名到那条 run 的会话', async () => {
  const { service, calls } = fakeService()
  assert.equal((await service.devReload(scope, 'run_1')).ok, true)
  assert.deepEqual(calls.reload, ['run_1'])
  await service.devReload(scope)
  assert.equal(calls.reload.at(-1), undefined, '省略 runId 时保持旧口径（undefined）')
})

// ───────────────────── 6. 票07 接缝：调试共享重定义通道 ─────────────────────

await check('★★ 票07 接缝：devLoopFor 把「调试会话共享 JDI 连接」注入 DevLoopContext（会话断开自动失效）', async () => {
  const { service } = fakeService()
  let received
  service.domain = javaHost({
    devLoop: {
      id: 'jvm',
      label: 'JVM reload',
      runTypes: ['spring-boot'],
      strategies: ['hotswap'],
      create: (context) => {
        received = context
        return { prepare: async () => fakePlan(), dispose() {} }
      },
    },
  })
  service.devLoops = new Map()
  let debugAlive = true
  const redefined = []
  service.liveDebugSession = () => ({
    redefineAvailable: () => debugAlive,
    async redefineClasses(definitions) {
      redefined.push(definitions)
      return { ok: true, count: definitions.length }
    },
  })
  await service.devLoopFor('D:/w')
  assert.ok(received?.reloadPorts?.sharedRedefine !== undefined, '必须注入 sharedRedefine 通道')
  // ★ 票 11：dev loop 创建时必须带上构建端口（没有构建工具时省略 = 语言插件给可读降级）。
  assert.equal('build' in (received ?? {}), false, '没有构建工具时不塞一个假端口')
  service.devLoops = new Map()
  const markerPort = { projectModel: async () => ({ units: [], warnings: [] }) }
  let resolveCalls = 0
  // ★ 票 13：解析产物是 `{ port, id }`（标识给 dev 请求，端口给 loop 创建）。
  service.resolveBuildPortFor = async () => {
    resolveCalls += 1
    return { port: markerPort, id: 'maven' }
  }
  let withBuild
  service.domain = javaHost({
    devLoop: {
      id: 'jvm',
      label: 'JVM reload',
      runTypes: ['spring-boot'],
      strategies: ['hotswap'],
      create: (context) => {
        withBuild = context
        return { prepare: async () => fakePlan(), dispose() {} }
      },
    },
  })
  const created = await service.devLoopFor('D:/w')
  assert.equal(withBuild?.build, markerPort, 'DevLoopContext.build 必须就是 core 解析出的端口')
  const cached = await service.devLoopFor('D:/w')
  assert.equal(cached, created, '同一工作区复用同一个 loop 实例')
  assert.equal(resolveCalls, 1, '缓存命中不再重复解析端口（每次创建路径都带端口，但只解析一次）')
  const channel = received.reloadPorts.sharedRedefine
  assert.equal(channel.available(), true)
  const outcome = await channel.redefine([{ name: 'com.shop.A', bytes: new Uint8Array([1, 2]) }])
  assert.equal(outcome.ok, true)
  assert.equal(outcome.count, 1)
  assert.equal(redefined.length, 1, '必须复用调试会话的 JDI 连接（不 spawn 独立工具）')
  debugAlive = false
  assert.equal(channel.available(), false, '调试会话断开后通道自动失效（语言插件回落独立连接）')
  const dead = await channel.redefine([{ name: 'com.shop.A', bytes: new Uint8Array([3]) }])
  assert.equal(dead.ok, false)
  assert.equal(dead.disconnected, true, '断连要显式标记，不能混成结构变化')
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
