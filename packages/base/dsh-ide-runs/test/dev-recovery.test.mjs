/**
 * 票 09 收口（runs 宿主侧）：**宿主重启后的热更新会话重建判定**。
 *
 * 覆盖三层（都不依赖真实 Java 进程）：
 *
 * 1. `dev/recovery.ts` 的纯判定（`devRecoveryOf`）与进程探针；
 * 2. `RunRegistry.clearDev` 能清**历史记录**（并写回盘）、`RunRegistry.revive`
 *    把「进程还活着」的历史记录接管成活实例（`live` / `status: running` / dev 保留）；
 * 3. `RunsService.recoverDevSessions` 的编排：进程没了 → 清 dev；进程还在 → 接管；
 *    没有 dev 的记录完全不碰。
 * 4. 票 13：有 dev 没 pid 时先用注入的假反查补 pid —— 命中才 revive（记录带
 *    pid 接管并落盘）；不命中 / 不唯一 / 反查抛错 → 仍保守清 dev，不猜。
 *
 * 跑法：`node test/dev-recovery.test.mjs`（已串进 package.json 的 test 脚本）。
 */
import assert from 'node:assert/strict'

const { devRecoveryOf, processAlive, terminateProcess } = await import('../lib/recovery.js')
const { RunRegistry } = await import('../lib/registry.js')
const { RunsService } = await import('../lib/service.js')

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

/** 假探针：只有 listed 里的 pid 算活着。 */
function probeOf(alivePids = []) {
  const seen = []
  return {
    seen,
    processAlive(pid) {
      seen.push(pid)
      return alivePids.includes(pid)
    },
  }
}

/** 一条带 dev 状态的盘上记录（宿主被杀后读回来的形状）。 */
function devRecord(overrides = {}) {
  return {
    id: 'run_dev_1',
    label: 'dev: demo',
    kind: 'maven',
    mode: 'run',
    module: 'order-service',
    entryPoint: 'com.shop.A',
    argv: ['C:/jdk/bin/java', '@/tmp/dev.args'],
    cwd: 'D:/w/order-service',
    status: 'stopped',
    failure: 'The host was shut down while this run was live, so the record can no longer be trusted',
    pid: 4242,
    ports: [],
    startedAt: 1,
    endedAt: 2,
    exitCode: null,
    signal: null,
    logBytes: 0,
    logLossy: false,
    dev: { runId: 'run_dev_1', label: 'demo', bootModule: 'order-service', mainClass: 'com.shop.A', phase: 'watching', strategy: 'jdi', debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 }, watchedModules: [], warnings: [] },
    ...overrides,
  }
}

/** 注册表默认值（和 service.defaults() 同形）。 */
const defaults = { logMaxBytes: 1024, logSpillBytes: 0, graceMs: 500, maxConcurrentRuns: 0, middlewareReadyMs: 1000 }

/** 假 ctx（接管实例只会在 stop 时用到，这里不 stop）。 */
const ctx = { subprocess: { spawn: () => assert.fail('recovery must never spawn a process') } }

/** 接上一条假的存储，把记录读进 history。 */
function registryWith(records, saved = []) {
  const registry = new RunRegistry()
  registry.attachStore({
    load: () => records,
    async save(record) {
      saved.push(record)
    },
    async remove() {},
    async close() {},
  })
  return registry
}

// ───────────────────── 1. 纯判定 ─────────────────────

await check('★ devRecoveryOf：没有 dev 状态 → none（与热更新无关的记录不判）', () => {
  const probe = probeOf([4242])
  const decision = devRecoveryOf({ pid: 4242 }, probe)
  assert.deepEqual(decision, { kind: 'none' })
  assert.deepEqual(probe.seen, [], '没有 dev 状态时连探针都不该调')
})

await check('★★ devRecoveryOf：pid 还活着 → keep（保留 dev，交给状态条触发重新 attach）', () => {
  const decision = devRecoveryOf(devRecord(), probeOf([4242]))
  assert.deepEqual(decision, { kind: 'keep' })
})

await check('★★ devRecoveryOf：pid 已经不在 → clear（并给出可读原因）', () => {
  const decision = devRecoveryOf(devRecord(), probeOf([]))
  assert.equal(decision.kind, 'clear')
  assert.match(decision.reason, /no longer running/u)
})

await check('★ devRecoveryOf：拿不到 pid（raw java 启动）→ 无法确认，保守 clear（不假装开着）', () => {
  const probe = probeOf([4242])
  const decision = devRecoveryOf(devRecord({ pid: undefined }), probe)
  assert.equal(decision.kind, 'clear')
  assert.match(decision.reason, /no pid/u)
  assert.deepEqual(probe.seen, [], '没有 pid 时无从探活')
})

await check('★ processAlive：当前进程为 true；不存在的 pid / 非法输入为 false（不抛）', () => {
  assert.equal(processAlive(process.pid), true)
  assert.equal(processAlive(2_147_483_647), false)
  assert.equal(processAlive(0), false)
  assert.equal(processAlive(-1), false)
  assert.equal(processAlive(Number.NaN), false)
})

await check('★ terminateProcess：已经不存在的进程 → 直接成功（不卡宽限期）', async () => {
  const startedAt = Date.now()
  const clean = await terminateProcess(2_147_483_647, 5_000)
  assert.equal(clean, true)
  assert.ok(Date.now() - startedAt < 1_500, '进程早没了就不该等满宽限')
})

// ───────────────────── 2. 注册表：清历史 dev / 接管 ─────────────────────

await check('★★ clearDev：历史记录上的 dev 被摘掉并写回盘（记录自洽）', () => {
  const saved = []
  const registry = registryWith([devRecord()], saved)
  const cleared = registry.clearDev('run_dev_1')
  assert.ok(cleared !== undefined)
  assert.equal(cleared.dev, undefined, '历史记录上的 dev 必须整个摘掉')
  assert.equal(registry.history.get('run_dev_1')?.dev, undefined, '内存里的历史记录也要同步')
  assert.ok(
    saved.some((record) => record.id === 'run_dev_1' && record.dev === undefined),
    '清理后的记录必须写回盘 —— 否则下次启动又拿假状态判一遍',
  )
})

await check('★ clearDev：记录本来就没有 dev / id 不存在 → undefined（不写盘、不报错）', () => {
  const saved = []
  const registry = registryWith([devRecord({ dev: undefined })], saved)
  assert.equal(registry.clearDev('run_dev_1'), undefined)
  assert.equal(registry.clearDev('run_nope_1'), undefined)
  assert.deepEqual(saved, [], '什么都不用改时不许写盘')
})

await check('★★ revive：进程还活着的历史记录接管成活的 run（running / live / dev 保留）', () => {
  const saved = []
  const registry = registryWith([devRecord()], saved)
  const instance = registry.revive(devRecord(), defaults, ctx)
  assert.ok(instance !== undefined, '历史记录的进程还活着时必须能接管')
  assert.equal(instance.live, true, '接管后的实例必须是活的 —— devAttach 只认活实例')
  assert.equal(instance.record.status, 'running')
  assert.equal(instance.record.pid, 4242)
  assert.ok(instance.record.dev !== undefined, '接管的意义就是保留 dev 状态（允许重新 attach）')
  assert.equal(registry.get('run_dev_1'), instance, '实例必须进注册表')
  assert.equal(registry.history.has('run_dev_1'), false, '不能同时留在 history 里（会重复列出）')
  assert.ok(
    saved.some((record) => record.id === 'run_dev_1' && record.status === 'running'),
    '接管后要把 running 写回盘（否则下次重启又判成 stopped）',
  )
  // 接管记录的「上一轮宿主」痕迹必须清掉。
  assert.equal(instance.record.endedAt, undefined)
  assert.equal(instance.record.failure, undefined)
  assert.equal(instance.record.exitCode, undefined)
})

await check('★ revive：重复接管 / 不存在的历史记录 → 不重复造实例', () => {
  const registry = registryWith([devRecord()])
  const first = registry.revive(devRecord(), defaults, ctx)
  const second = registry.revive(devRecord(), defaults, ctx)
  assert.equal(second, first, '同一个 id 只能有一个活实例')
  const registry2 = registryWith([])
  assert.equal(registry2.revive(devRecord(), defaults, ctx), undefined)
})

// ───────────────────── 3. service 编排 ─────────────────────

/**
 * 造一个只跑 `recoverDevSessions` 的假 service。
 * @param records - `registry.list()` 的返回。
 * @param options - `liveIds`：这些 id 的实例算活着（跳过判定）。
 */
function fakeService(records, options = {}) {
  const calls = { cleared: [], revived: [] }
  const service = {
    registry: {
      list: () => records,
      get: (id) =>
        (options.liveIds ?? []).includes(id) ? { live: true, record: records.find((record) => record.id === id) } : undefined,
      clearDev(id) {
        calls.cleared.push(id)
        return { id }
      },
      revive(record, receivedDefaults, receivedCtx) {
        calls.revived.push({ record, defaults: receivedDefaults, ctx: receivedCtx })
        return options.reviveFails === true ? undefined : { live: true }
      },
    },
    defaults: () => defaults,
    log: { info() {}, warn() {}, debug() {} },
    // 票 13：恢复判定前的补 pid 编排（反查本身由用例注入的 fake lookup 提供）。
    withRecoveredPid: RunsService.prototype.withRecoveredPid,
  }
  return { service, calls }
}

await check('★★ recoverDevSessions：进程不在的 dev 记录 → clearDev（不 revive）', async () => {
  const { service, calls } = fakeService([devRecord()])
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([]))
  assert.deepEqual(calls.cleared, ['run_dev_1'])
  assert.deepEqual(calls.revived, [], '进程没了就不能接管')
})

await check('★★ recoverDevSessions：进程还活着 → revive（保留 dev，不自动 attach / 不开端口）', async () => {
  const { service, calls } = fakeService([devRecord()])
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([4242]))
  assert.deepEqual(calls.cleared, [], '进程还活着时不能清 dev')
  assert.equal(calls.revived.length, 1)
  assert.equal(calls.revived[0].record.id, 'run_dev_1')
  assert.equal(calls.revived[0].ctx, ctx, '接管要用同一个宿主上下文（之后停止孤儿进程）')
  assert.equal(calls.revived[0].defaults, defaults)
})

await check('★ recoverDevSessions：没有 dev 的记录 / 本次宿主自己起的活实例 → 完全不碰', async () => {
  const plain = devRecord({ id: 'run_plain_1', dev: undefined })
  const live = devRecord({ id: 'run_live_1' })
  const { service, calls } = fakeService([plain, live], { liveIds: ['run_live_1'] })
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([4242]))
  assert.deepEqual(calls.cleared, [])
  assert.deepEqual(calls.revived, [], '内存里还活着的实例有自己的 dev 会话，不需要重建')
})

await check('★ recoverDevSessions：revive 失败（记录已被别处删掉）→ 退化成清 dev，不留假状态', async () => {
  const { service, calls } = fakeService([devRecord()], { reviveFails: true })
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([4242]))
  assert.deepEqual(calls.revived.length, 1)
  assert.deepEqual(calls.cleared, ['run_dev_1'], '接管不了就不能留着 dev 假装还开着')
})

// ───────────────────── 4. 票 13：无 pid 时先反查 ─────────────────────

/**
 * 假 pid 反查：记录被问过哪些记录，返回给定结果（函数可做逐条结果）。
 * @param result - `PidLookupResult` 或 `(record) => PidLookupResult`。
 */
function lookupOf(result) {
  const seen = []
  return {
    seen,
    lookup(record) {
      seen.push(record)
      return Promise.resolve(typeof result === 'function' ? result(record) : result)
    },
  }
}

await check('★ 票13 recoverDevSessions：记录已有 pid → 完全不反查（不浪费 jcmd、不覆盖一手 pid）', async () => {
  const { service, calls } = fakeService([devRecord()])
  const fake = lookupOf({ kind: 'found', pid: 9999, jcmd: 'jcmd' })
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([4242]), fake.lookup)
  assert.deepEqual(fake.seen, [], '有 pid 的记录不该触发反查')
  assert.equal(calls.revived[0].record.pid, 4242, 'revive 用的还是盘上的 pid')
})

await check('★★ 票13 recoverDevSessions：无 pid + 反查唯一命中 → 记录带 pid 进 revive（接管并落盘）', async () => {
  const { service, calls } = fakeService([devRecord({ pid: undefined })])
  const fake = lookupOf({ kind: 'found', pid: 7777, jcmd: 'C:/jdk/bin/jcmd' })
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([7777]), fake.lookup)
  assert.deepEqual(fake.seen.map((record) => record.id), ['run_dev_1'], '无 pid 的记录必须反查一次')
  assert.deepEqual(calls.cleared, [], '命中且进程活着时不能清 dev')
  assert.equal(calls.revived.length, 1)
  assert.equal(calls.revived[0].record.pid, 7777, '反查到的 pid 必须随记录交给 revive（revive 落盘时一起写回）')
})

await check('★★ 票13 recoverDevSessions：反查不唯一（ambiguous）→ 不猜，仍保守清 dev、不接管', async () => {
  const { service, calls } = fakeService([devRecord({ pid: undefined })])
  const fake = lookupOf({ kind: 'ambiguous', pids: [1001, 1002], reason: '2 JVMs match' })
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([1001, 1002]), fake.lookup)
  assert.deepEqual(calls.revived, [], '多个命中时绝不能随便挑一个接管')
  assert.deepEqual(calls.cleared, ['run_dev_1'], '无法确认身份 → 保守清 dev')
})

await check('★ 票13 recoverDevSessions：反查不命中 / jcmd 不可用 / 反查抛错 → 都不阻断恢复，仍清 dev', async () => {
  for (const result of [
    { kind: 'not-found', reason: 'no JVM matches' },
    { kind: 'unavailable', reason: 'jcmd is unavailable' },
  ]) {
    const { service, calls } = fakeService([devRecord({ pid: undefined })])
    await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([7777]), lookupOf(result).lookup)
    assert.deepEqual(calls.revived, [], `${result.kind} 时不能接管`)
    assert.deepEqual(calls.cleared, ['run_dev_1'], `${result.kind} 时保守清 dev`)
  }
  // 反查本身抛错（执行器异常 / 实现 bug）：恢复判定的其它记录照常跑，不整体失败。
  const { service, calls } = fakeService([devRecord({ pid: undefined })])
  const throwing = async () => {
    throw new Error('jcmd exploded')
  }
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([7777]), throwing)
  assert.deepEqual(calls.cleared, ['run_dev_1'], '反查抛错也要保守清 dev，而不是让恢复整体崩掉')
})

await check('★ 票13 recoverDevSessions：反查命中但 revive 失败 → 仍退化成清 dev（不留假状态）', async () => {
  const { service, calls } = fakeService([devRecord({ pid: undefined })], { reviveFails: true })
  const fake = lookupOf({ kind: 'found', pid: 7777, jcmd: 'jcmd' })
  await RunsService.prototype.recoverDevSessions.call(service, ctx, probeOf([7777]), fake.lookup)
  assert.equal(calls.revived.length, 1)
  assert.deepEqual(calls.cleared, ['run_dev_1'])
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
