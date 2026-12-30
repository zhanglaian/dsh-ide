/**
 * 端口注册表单测（`node test/...`，与仓库其它测试同风格）。
 *
 * 盯的都是契约里"错了客户端就会误建/误清转发规则"的地方：
 * - 入表**必须**先过 TCP 验证；验证失败一条都不写；
 * - revision 只在可见字段变化时 +1（verifiedAt 刷新不算）；
 * - 连续 2 次验证失败才移除（服务重启窗口里不能抖动）；
 * - run 桥接：只收 `expectedPort` + `source === 'log'` 的端口，run 不再 live 时移除；
 * - 能力位 / `degraded` / `reason` 码按契约 §6。
 */
import assert from 'node:assert/strict'

const lib = '../lib/'
const { PortsRegistry, verifyListeningPort } = await import(`${lib}registry.js`)

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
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

/**
 * 造一个可控的验证器。
 * @param {string | undefined} host - 返回的地址（undefined = 不通）。
 * @returns {{ verify: (port: number) => Promise<string | undefined>, calls: number[] }} 验证器与调用记录。
 */
function verifier(host = '127.0.0.1') {
  const calls = []
  return {
    calls,
    verify: async (port) => {
      calls.push(port)
      return host
    },
  }
}

/**
 * 造一个注册表（时间用手动时钟，避免测试里等真实时间）。
 * @param {object} [options] - 覆盖项。
 * @returns {object} 注册表与时钟。
 */
function makeRegistry(options = {}) {
  let clock = 1000
  const verify = options.verify ?? verifier().verify
  const registry = new PortsRegistry({
    now: () => clock,
    verify,
    instanceId: 'test-instance',
    pid: 12345,
    pluginVersion: '9.9.9',
  })
  return {
    registry,
    advance: (ms) => {
      clock += ms
    },
  }
}

process.stdout.write('\n── 快照形状 / 能力位 ──\n')

await check('空快照带契约字段，默认 degraded（report 路由未挂）', async () => {
  const { registry } = makeRegistry()
  const snapshot = registry.snapshot()
  assert.equal(snapshot.schemaVersion, 1)
  assert.equal(snapshot.instanceId, 'test-instance')
  assert.equal(snapshot.pid, 12345)
  assert.equal(snapshot.pluginVersion, '9.9.9')
  assert.ok(!Number.isNaN(Date.parse(snapshot.startedAt)))
  assert.equal(snapshot.revision, 0)
  assert.deepEqual(snapshot.ports, [])
  assert.equal(snapshot.capabilities.terminalPid, false)
  assert.equal(snapshot.capabilities.outputScan, false)
  assert.equal(snapshot.capabilities.projectConfig, true)
  assert.equal(snapshot.capabilities.processAttribution, 'unknown')
  assert.equal(snapshot.capabilities.processAttributionReason, null)
  assert.equal(snapshot.state, 'degraded')
  assert.equal(snapshot.reason, 'web-server-unavailable')
})

await check('能力位齐了 → ready；代码按契约 §6 落位', async () => {
  const { registry } = makeRegistry()
  registry.setWebServerAvailable(true)
  registry.setTerminalPid('wrapped')
  const snapshot = registry.snapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.reason, null)
  assert.deepEqual(snapshot.capabilities, {
    terminalPid: 'wrapped',
    terminalPidReason: null,
    outputScan: true,
    projectConfig: true,
    processAttribution: 'unknown',
    processAttributionReason: null,
  })
})

await check('terminalPid 不可用 → degraded + 原因码', async () => {
  const { registry } = makeRegistry()
  registry.setWebServerAvailable(true)
  registry.setTerminalPid(false, 'terminal-pid-not-writable')
  const snapshot = registry.snapshot()
  assert.equal(snapshot.state, 'degraded')
  assert.equal(snapshot.reason, 'terminal-pid-not-writable')
  assert.equal(snapshot.capabilities.terminalPid, false)
  assert.equal(snapshot.capabilities.terminalPidReason, 'terminal-pid-not-writable')
})

await check('webServer 缺席 → web-server-unavailable（P2 正常时仍降级）', async () => {
  const { registry } = makeRegistry()
  registry.setTerminalPid('wrapped')
  assert.equal(registry.snapshot().reason, 'web-server-unavailable')
})

await check('★ D12：归属判据默认 unknown；降级只写能力位，不改 state/reason（不弹黄条）', () => {
  const { registry } = makeRegistry()
  registry.setWebServerAvailable(true)
  registry.setTerminalPid('wrapped')
  assert.equal(registry.snapshot().capabilities.processAttribution, 'unknown')
  assert.equal(registry.snapshot().capabilities.processAttributionReason, null)

  registry.setProcessAttribution('degraded', 'collector-failed')
  const degraded = registry.snapshot()
  assert.equal(degraded.capabilities.processAttribution, 'degraded')
  assert.equal(degraded.capabilities.processAttributionReason, 'collector-failed')
  // 契约 §6 的 state/reason 驱动客户端黄色降级条：正常平台上偶发采集失败
  // 不能把整块转发面标成 degraded（D12 只做加法、不误报）。
  assert.equal(degraded.state, 'ready')
  assert.equal(degraded.reason, null)

  registry.setProcessAttribution('available')
  const recovered = registry.snapshot()
  assert.equal(recovered.capabilities.processAttribution, 'available')
  assert.equal(recovered.capabilities.processAttributionReason, null)
})

process.stdout.write('\n── 入表 / revision ──\n')

await check('★ 验证通过才入表，revision +1 并广播 upsert', async () => {
  const { registry } = makeRegistry()
  const events = []
  registry.subscribe((event) => events.push(event))
  const ok = await registry.assert(5173, { owner: 'terminal', label: 'web-shop · 终端', source: 'terminal-output' })
  assert.equal(ok, true)
  const snapshot = registry.snapshot()
  assert.equal(snapshot.ports.length, 1)
  assert.deepEqual(snapshot.ports[0], {
    port: 5173,
    host: '127.0.0.1',
    owner: 'terminal',
    label: 'web-shop · 终端',
    state: 'listening',
    source: 'terminal-output',
    verifiedAt: 1000,
  })
  assert.equal(snapshot.revision, 1)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'upsert')
  assert.equal(events[0].revision, 1)
})

await check('★ 验证不通过：不入表、不广播', async () => {
  const { registry } = makeRegistry({ verify: async () => undefined })
  const events = []
  registry.subscribe((event) => events.push(event))
  assert.equal(await registry.assert(8080, { owner: 'run', label: 'user-service', source: 'run-port' }), false)
  assert.equal(registry.snapshot().ports.length, 0)
  assert.equal(events.length, 0)
  assert.equal(registry.snapshot().revision, 0)
})

await check('同一端口只留一条；同元信息不重复提 revision', async () => {
  const { registry, advance } = makeRegistry()
  await registry.assert(5173, { owner: 'terminal', label: 'a · 终端', source: 'terminal-output' })
  const first = registry.snapshot().revision
  advance(100)
  await registry.assert(5173, { owner: 'terminal', label: 'a · 终端', source: 'terminal-output' })
  assert.equal(registry.snapshot().revision, first)
  assert.equal(registry.snapshot().ports.length, 1)
})

await check('元信息变了才算变更（label/source 更新）', async () => {
  const { registry, advance } = makeRegistry()
  await registry.assert(5173, { owner: 'terminal', label: 'a', source: 'terminal-output' })
  const first = registry.snapshot().revision
  advance(5000)
  await registry.assert(5173, { owner: 'run', label: 'user-service', source: 'run-port', runId: 'run_1' })
  const snapshot = registry.snapshot()
  assert.equal(snapshot.revision, first + 1)
  assert.equal(snapshot.ports[0].owner, 'run')
  assert.equal(snapshot.ports[0].label, 'user-service')
  assert.equal(snapshot.ports[0].runId, 'run_1')
})

await check('非法端口（0 / 70000 / 小数）一律拒绝', async () => {
  const { registry } = makeRegistry()
  for (const port of [0, 70000, 1.5, -1]) {
    assert.equal(await registry.assert(port, { owner: 'run', label: 'x', source: 'run-port' }), false)
  }
  assert.equal(registry.snapshot().ports.length, 0)
})

await check('★ 端口上限 64（防御）', async () => {
  const { registry } = makeRegistry()
  for (let port = 10000; port < 10065; port++) {
    await registry.assert(port, { owner: 'run', label: 'x', source: 'run-port' })
  }
  assert.equal(registry.snapshot().ports.length, 64)
})

process.stdout.write('\n── 存活复验 ──\n')

await check('★ 连续 2 次验证失败才移除，并广播 remove', async () => {
  let host = '127.0.0.1'
  const { registry } = makeRegistry({ verify: async () => host })
  const events = []
  registry.subscribe((event) => events.push(event))
  await registry.assert(3000, { owner: 'terminal', label: '终端', source: 'terminal-output' })
  host = undefined
  assert.deepEqual(await registry.tick(), [])
  assert.equal(registry.snapshot().ports.length, 1)
  assert.deepEqual(await registry.tick(), [3000])
  assert.equal(registry.snapshot().ports.length, 0)
  assert.equal(events.at(-1).type, 'remove')
  assert.equal(events.at(-1).port, 3000)
})

await check('验证恢复后失败计数清零（抖动不该积累）', async () => {
  let host = '127.0.0.1'
  const { registry } = makeRegistry({ verify: async () => host })
  await registry.assert(3000, { owner: 'terminal', label: '终端', source: 'terminal-output' })
  host = undefined
  await registry.tick()
  host = '127.0.0.1'
  await registry.tick()
  host = undefined
  await registry.tick()
  assert.equal(registry.snapshot().ports.length, 1)
  await registry.tick()
  assert.equal(registry.snapshot().ports.length, 0)
})

await check('验证成功只刷新 verifiedAt、不提 revision', async () => {
  const { registry, advance } = makeRegistry()
  await registry.assert(3000, { owner: 'terminal', label: '终端', source: 'terminal-output' })
  const revision = registry.snapshot().revision
  advance(2000)
  await registry.tick()
  assert.equal(registry.snapshot().revision, revision)
  assert.equal(registry.snapshot().ports[0].verifiedAt, 3000)
})

await check('地址从 127.0.0.1 漂到 ::1 算变更', async () => {
  let host = '127.0.0.1'
  const { registry, advance } = makeRegistry({ verify: async () => host })
  await registry.assert(3000, { owner: 'terminal', label: '终端', source: 'terminal-output' })
  host = '::1'
  advance(2000)
  await registry.tick()
  const snapshot = registry.snapshot()
  assert.equal(snapshot.ports[0].host, '::1')
  assert.equal(snapshot.revision, 2)
})

await check('remove 不存在端口是 no-op；存在时提 revision', async () => {
  const { registry } = makeRegistry()
  assert.equal(registry.remove(9999), false)
  await registry.assert(3000, { owner: 'terminal', label: '终端', source: 'terminal-output' })
  assert.equal(registry.remove(3000), true)
  assert.equal(registry.snapshot().revision, 2)
})

process.stdout.write('\n── run 面板桥接 ──\n')

await check('★ 收 expectedPort / log / probe；probe 映射为 run-probe', async () => {
  const { registry } = makeRegistry()
  await registry.syncRuns([
    {
      id: 'run_a',
      label: 'user-service',
      expectedPort: 8081,
      ports: [
        { port: 9090, source: 'log' },
        { port: 9191, source: 'probe' },
      ],
    },
  ])
  const ports = registry.snapshot().ports
  assert.deepEqual(
    ports.map((port) => [port.port, port.owner, port.source, port.runId]),
    [
      [8081, 'run', 'run-port', 'run_a'],
      [9090, 'run', 'run-log', 'run_a'],
      [9191, 'run', 'run-probe', 'run_a'],
    ],
  )
})

await check('★ compose 兜底来源 expected → run-port，绝不映射成 run-probe', async () => {
  const { registry } = makeRegistry()
  await registry.syncRuns([{ id: 'run_compose', label: 'redis', ports: [{ port: 16379, source: 'expected' }] }])
  assert.deepEqual(
    registry.snapshot().ports.map((port) => [port.port, port.source]),
    [[16379, 'run-port']],
    'compose 兜底只是配置期望，不能冒充归属事实（run-probe）',
  )
})

await check('★ expected 与真实 probe 同端口时 run-probe 保持；不同端口的 log 不被顶掉', async () => {
  const { registry } = makeRegistry()
  await registry.syncRuns([
    {
      id: 'run_compose',
      label: 'redis',
      ports: [
        { port: 9090, source: 'log' },
        { port: 16379, source: 'expected' },
        { port: 16379, source: 'probe' },
      ],
    },
  ])
  assert.deepEqual(
    registry.snapshot().ports.map((port) => [port.port, port.source]),
    [
      [9090, 'run-log'],
      [16379, 'run-probe'],
    ],
  )
})

await check('★ run argv 的显式端口以 command-line 入表；优先级低于 expectedPort / log', async () => {
  const { registry } = makeRegistry()
  await registry.syncRuns([
    {
      id: 'run_cmd',
      label: 'node-service',
      argv: ['node', 'server.js', '--port', '3000', '-Dserver.port=3001', '--addr', ':3002'],
      expectedPort: 3001,
      ports: [{ port: 3000, source: 'log' }],
    },
  ])
  assert.deepEqual(
    registry.snapshot().ports.map((port) => [port.port, port.owner, port.source, port.runId]),
    [
      [3000, 'run', 'run-log', 'run_cmd'],
      [3001, 'run', 'run-port', 'run_cmd'],
      [3002, 'run', 'command-line', 'run_cmd'],
    ],
  )
})

await check('★ run argv 没有显式端口时什么都不加；换 argv 后旧端口被移除', async () => {
  const { registry, advance } = makeRegistry()
  await registry.syncRuns([{ id: 'run_cmd', label: 'maven-service', argv: ['mvn', 'spring-boot:run'] }])
  assert.deepEqual(registry.snapshot().ports, [])
  advance(5000)
  await registry.syncRuns([{ id: 'run_cmd', label: 'maven-service', argv: ['mvn', 'spring-boot:run', '--server.port=8080'] }])
  assert.deepEqual(
    registry.snapshot().ports.map((port) => [port.port, port.source]),
    [[8080, 'command-line']],
  )
  advance(5000)
  await registry.syncRuns([{ id: 'run_cmd', label: 'maven-service', argv: ['mvn', 'spring-boot:run', '--server.port=8081'] }])
  assert.deepEqual(
    registry.snapshot().ports.map((port) => [port.port, port.source]),
    [[8081, 'command-line']],
  )
})

await check('★ probe 不能绕过 TCP 闸：实测不通就不入表', async () => {
  const { registry } = makeRegistry({ verify: async () => undefined })
  await registry.syncRuns([{ id: 'run_a', label: 'user-service', ports: [{ port: 8080, source: 'probe' }] }])
  assert.deepEqual(registry.snapshot().ports, [])
  assert.equal(registry.snapshot().revision, 0)
})

await check('★ run 不再 live → run-port / run-probe 端口被移除；terminal 端口不受影响', async () => {
  const { registry, advance } = makeRegistry()
  await registry.assert(3000, { owner: 'terminal', label: '终端', source: 'terminal-output' })
  await registry.syncRuns([
    {
      id: 'run_a',
      label: 'user-service',
      expectedPort: 8081,
      ports: [{ port: 9090, source: 'probe' }],
    },
  ])
  assert.equal(registry.snapshot().ports.length, 3)
  advance(5000)
  await registry.syncRuns([])
  const ports = registry.snapshot().ports
  assert.equal(ports.length, 1)
  assert.equal(ports[0].port, 3000)
})

await check('run-probe 重复同步同一端口不产生 revision 抖动', async () => {
  const { registry, advance } = makeRegistry()
  const records = [{ id: 'run_a', label: 'user-service', ports: [{ port: 8080, source: 'probe' }] }]
  await registry.syncRuns(records)
  const revision = registry.snapshot().revision
  advance(5000)
  await registry.syncRuns(records)
  assert.equal(registry.snapshot().revision, revision)
  assert.equal(registry.snapshot().ports[0].source, 'run-probe')
})

await check('run 端口保留时不会重建（revision 稳定）', async () => {
  const { registry, advance } = makeRegistry()
  await registry.syncRuns([{ id: 'run_a', label: 'user-service', expectedPort: 8081 }])
  const revision = registry.snapshot().revision
  advance(5000)
  await registry.syncRuns([{ id: 'run_a', label: 'user-service', expectedPort: 8081 }])
  assert.equal(registry.snapshot().revision, revision)
})

process.stdout.write('\n── 来源优先级（只升级，不降级）──\n')

await check('★ 优先级链：config < command-line < output < run-log < run-port < run-probe', async () => {
  const { registry, advance } = makeRegistry()
  const steps = [
    { source: 'project-config', owner: 'terminal', label: '项目配置' },
    { source: 'command-line', owner: 'terminal', label: '命令行' },
    { source: 'terminal-output', owner: 'terminal', label: '终端输出' },
    { source: 'run-log', owner: 'run', label: '日志' },
    { source: 'run-port', owner: 'run', label: '预计端口' },
    { source: 'run-probe', owner: 'run', label: '进程组' },
  ]
  for (const [index, step] of steps.entries()) {
    const meta =
      step.owner === 'run'
        ? { owner: step.owner, label: step.label, source: step.source, runId: 'run_a' }
        : { owner: step.owner, label: step.label, source: step.source, terminalId: 'term_1' }
    assert.equal(await registry.assert(8080, meta), true)
    const snapshot = registry.snapshot()
    assert.equal(snapshot.schemaVersion, 1)
    assert.equal(snapshot.ports[0].source, step.source)
    assert.equal(snapshot.revision, index + 1)
    advance(10)
  }
  assert.equal(registry.snapshot().ports[0].label, '进程组')
})

await check('★ 低优先级来源重复上报不改写高优先级 meta，也不提 revision', async () => {
  const { registry, advance } = makeRegistry()
  await registry.syncRuns([{ id: 'run_a', label: 'user-service', ports: [{ port: 8080, source: 'probe' }] }])
  const before = registry.snapshot()
  const events = []
  registry.subscribe((event) => events.push(event))
  advance(5000)
  for (const meta of [
    { owner: 'run', label: 'user-service', source: 'run-port', runId: 'run_a' },
    { owner: 'run', label: 'user-service', source: 'run-log', runId: 'run_a' },
    { owner: 'terminal', label: 'web-shop · 终端', source: 'terminal-output', terminalId: 'term_1' },
    { owner: 'terminal', label: 'web-shop · 终端', source: 'command-line', terminalId: 'term_1' },
    { owner: 'terminal', label: 'web-shop · 终端', source: 'project-config', terminalId: 'term_1' },
  ]) {
    assert.equal(await registry.assert(8080, meta), true)
  }
  const after = registry.snapshot()
  assert.equal(after.revision, before.revision)
  assert.equal(after.ports[0].source, 'run-probe')
  assert.equal(after.ports[0].owner, 'run')
  assert.equal(after.ports[0].label, 'user-service')
  assert.equal(after.ports[0].runId, 'run_a')
  assert.equal(after.ports[0].terminalId, undefined)
  assert.equal(events.length, 0)
})

await check('★ 同优先级重复上报也不改写（先入为主，避免抖动）', async () => {
  const { registry, advance } = makeRegistry()
  await registry.syncRuns([{ id: 'run_a', label: 'user-service', ports: [{ port: 8080, source: 'probe' }] }])
  const revision = registry.snapshot().revision
  advance(5000)
  await registry.assert(8080, { owner: 'run', label: '另一个服务', source: 'run-probe', runId: 'run_b' })
  const port = registry.snapshot().ports[0]
  assert.equal(port.label, 'user-service')
  assert.equal(port.runId, 'run_a')
  assert.equal(registry.snapshot().revision, revision)
})

await check('terminal-probe 是归属事实：可入表且不被文本来源降级', async () => {
  const { registry } = makeRegistry()
  await registry.assert(5173, {
    owner: 'terminal',
    label: 'web-shop · 终端',
    source: 'terminal-probe',
    terminalId: 'term_1',
  })
  await registry.assert(5173, { owner: 'run', label: 'user-service', source: 'run-log', runId: 'run_a' })
  const port = registry.snapshot().ports[0]
  assert.equal(port.source, 'terminal-probe')
  assert.equal(port.owner, 'terminal')
  assert.equal(port.terminalId, 'term_1')
})

await check('★ 并发上报也按优先级收敛：慢的低优先级不能后到覆盖', async () => {
  const pending = []
  const { registry } = makeRegistry({
    verify: () =>
      new Promise((resolve) => {
        pending.push(() => resolve('127.0.0.1'))
      }),
  })
  const low = registry.assert(8080, {
    owner: 'terminal',
    label: 'web-shop · 终端',
    source: 'terminal-output',
    terminalId: 'term_1',
  })
  const high = registry.assert(8080, { owner: 'run', label: 'user-service', source: 'run-probe', runId: 'run_a' })
  assert.equal(pending.length, 2)
  pending[1]()
  await high
  assert.equal(registry.snapshot().ports[0].source, 'run-probe')
  pending[0]()
  await low
  const port = registry.snapshot().ports[0]
  assert.equal(port.source, 'run-probe')
  assert.equal(port.owner, 'run')
  assert.equal(port.runId, 'run_a')
})

await check('★ 同一次 sync 里 probe 优先于 expectedPort（与记录顺序无关）', async () => {
  const { registry } = makeRegistry()
  await registry.syncRuns([
    { id: 'run_a', label: '反查到端口的服务', ports: [{ port: 8080, source: 'probe' }] },
    { id: 'run_b', label: '带预计端口的服务', expectedPort: 8080 },
  ])
  const port = registry.snapshot().ports[0]
  assert.equal(port.source, 'run-probe')
  assert.equal(port.runId, 'run_a')
  assert.equal(port.label, '反查到端口的服务')
})

process.stdout.write('\n── 手动规则不参与注册表 ──\n')

await check('★ 快照里的 owner 只可能是 run / terminal，manual 一律拒绝', async () => {
  const { registry } = makeRegistry()
  const events = []
  registry.subscribe((event) => events.push(event))
  assert.equal(
    await registry.assert(8080, { owner: 'manual', label: '手动规则', source: 'project-config' }),
    false,
  )
  assert.deepEqual(registry.snapshot().ports, [])
  assert.equal(registry.snapshot().revision, 0)
  assert.equal(events.length, 0)

  await registry.syncRuns([
    { id: 'run_a', label: 'user-service', expectedPort: 8081, ports: [{ port: 9090, source: 'log' }, { port: 9191, source: 'probe' }] },
  ])
  await registry.assert(5173, { owner: 'terminal', label: 'web-shop · 终端', source: 'terminal-output', terminalId: 'term_1' })
  const owners = new Set(registry.snapshot().ports.map((port) => port.owner))
  assert.deepEqual([...owners].sort(), ['run', 'terminal'])
  assert.ok(registry.snapshot().ports.every((port) => port.owner !== 'manual'))
})

process.stdout.write('\n── 默认验证器 ──\n')

await check('默认验证器连不上时返回 undefined（不抛）', async () => {
  assert.equal(await verifyListeningPort(1, 100), undefined)
})

process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
