/**
 * `wrapTerminalSpawn` 单测（`node test/...`，与仓库其它测试同风格）。
 *
 * 盯的是这个包最危险的一段：**包裹 `ctx.subprocess.spawnTerminal`**。
 * 它一旦写坏，坏的不是"端口发现"，而是**终端本身**（用户点终端必崩）。
 *
 * 现场的形态（macOS + dsh 0.2.2-rc.1 实测）：
 * - `ctx.subprocess` 是 cordis 的 **traceable Proxy**：`get` 对函数每次返回新的
 *   "shadow method"函数，`set` 转发到真实实例；
 * - 旧实现"写一个 marker 再读回来比较"因此永远不相等 → 误判 `terminal-pid-not-writable`，
 *   并且 marker 留在真实实例上 → 终端 spawn 时抛 `Error('marker')`，
 *   界面显示「终端错误：marker」。
 *
 * 所以这里的断言分两类：能力探测结论要对，且**任何失败路径都不能留下副作用**。
 */
import assert from 'node:assert/strict'

const lib = '../lib/'
const { wrapTerminalSpawn, unwrapService, startTerminalPidDetection, probeIntervalMs } = await import(
  `${lib}terminal-pid.js`
)
const { PortsRegistry } = await import(`${lib}registry.js`)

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

/** 静默日志（这类测试只关心行为，不关心日志）。 */
const silentLog = { debug: () => undefined }

/**
 * 等一个条件成立（轮询粒度 5ms）。
 *
 * @param predicate - 条件（可异步）。
 * @param label - 超时时的说明。
 * @param timeoutMs - 超时。
 */
async function waitFor(predicate, label, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时：${label}`)
}

/** 假 ctx：没有官方 controller，只有 `subprocess`（走 wrapped 路径）。 */
function wrappedCtx(runtime) {
  return {
    get: () => undefined,
    inject: (names, callback) => {
      if (names.includes('subprocess')) callback({ subprocess: runtime, get: () => undefined })
      return () => undefined
    },
  }
}

/** 一个假的端口采集器：测试直接决定这一轮返回什么。 */
function fakeCollector() {
  const state = { result: { ok: true, ports: [] }, fail: false }
  const calls = []
  return {
    calls,
    state,
    async collect(roots) {
      calls.push(roots)
      if (state.fail) throw new Error('lsof missing')
      return state.result
    },
    stop() {},
  }
}

/** 造一个不结束的终端 handle。 */
function fakeHandle(pid, processGroupId) {
  return {
    pid,
    done: new Promise(() => undefined),
    inspectForeground: async () =>
      processGroupId === undefined ? undefined : { processGroupId },
  }
}

/** 造一个只负责回放 handle 的运行时。 */
function fakeRuntime(handle) {
  return {
    spawnTerminal: async () => handle,
  }
}

/**
 * 同时支持终端与采集命令的假运行时（默认采集器要真跑命令选择/解析链路）。
 *
 * 采到的端口不重要 —— 这组用例盯的是「按平台选了哪条命令」。
 * @param handle - 终端 handle。
 * @param spawns - 记录每条采集命令的 argv。
 */
function collectorRuntime(handle, spawns) {
  return {
    async spawnTerminal() {
      return handle
    },
    spawn(spec) {
      spawns.push([...spec.argv])
      let text = ''
      if (spec.argv[0] === 'netstat') {
        text =
          'Proto  Local Address          Foreign Address        State           PID\r\n' +
          'TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4321\r\n'
      } else if (spec.argv[0] === 'powershell') {
        text = '"ProcessId","ParentProcessId"\r\n"4321","1"\r\n'
      }
      return {
        done: Promise.resolve({ exitCode: 0 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
}

/** 一个行为正常的假运行时（方法在原型上，与 `LocalSubprocessRuntime` 同形）。 */
class FakeRuntime {
  async spawnTerminal(spec) {
    return { pid: 4321, cwd: spec.cwd, done: Promise.resolve() }
  }
}

/**
 * 模拟 cordis 4 的 traceable 服务代理：
 * `symbols.original` 指回真实实例；读函数拿到的是新绑定的函数；写转发到真实实例。
 *
 * @param target - 真实实例。
 * @returns 代理。
 */
function traceable(target) {
  return new Proxy(target, {
    get(raw, prop, receiver) {
      if (prop === Symbol.for('cordis.original')) return raw
      const value = Reflect.get(raw, prop, receiver)
      return typeof value === 'function' ? value.bind(raw) : value
    },
    set(raw, prop, value) {
      return Reflect.set(raw, prop, value)
    },
  })
}

await check('普通可写运行时：包裹成功、能记录 pid、卸载后无自有属性', async () => {
  const runtime = new FakeRuntime()
  const seen = []
  const result = wrapTerminalSpawn(runtime, (handle) => seen.push(handle.pid))
  assert.equal(result.ok, true)
  assert.equal(Object.hasOwn(runtime, 'spawnTerminal'), true)

  const handle = await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp' })
  assert.equal(handle.pid, 4321)
  assert.deepEqual(seen, [4321])

  result.dispose()
  assert.equal(Object.hasOwn(runtime, 'spawnTerminal'), false)
  await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp' })
  assert.deepEqual(seen, [4321])
})

await check('traceable 代理：不误判可写性、不留 marker、包装对终端生效', async () => {
  const raw = new FakeRuntime()
  const service = traceable(raw)
  // 旧实现的关键前提：写进去再读回来不是同一个函数（这里先确认模拟得像）。
  const probe = () => undefined
  service.spawnTerminal = probe
  assert.notEqual(service.spawnTerminal, probe)
  delete raw.spawnTerminal

  const seen = []
  const result = wrapTerminalSpawn(service, (handle) => seen.push(handle.pid))
  assert.equal(result.ok, true)
  assert.equal(result.reason, undefined)
  // 真实实例上是包装函数，不是 marker；通过代理调用也走包装。
  assert.equal(typeof Object.getOwnPropertyDescriptor(raw, 'spawnTerminal').value, 'function')
  const handle = await service.spawnTerminal({ argv: ['bash'], cwd: '/tmp' })
  assert.equal(handle.pid, 4321)
  assert.deepEqual(seen, [4321])

  result.dispose()
  assert.equal(Object.hasOwn(raw, 'spawnTerminal'), false)
  await service.spawnTerminal({ argv: ['bash'], cwd: '/tmp' })
  assert.deepEqual(seen, [4321])
})

await check('旧版 marker 遗留：自动清掉并恢复包裹能力（不再抛 Error(marker)）', async () => {
  const raw = new FakeRuntime()
  // 旧版探测在真实实例上留下的就是这个函数（名字 marker + 函数体 throw marker）。
  const marker = () => {
    throw new Error('marker')
  }
  raw.spawnTerminal = marker
  assert.throws(() => raw.spawnTerminal({}), /marker/)

  const seen = []
  const result = wrapTerminalSpawn(raw, (handle) => seen.push(handle.pid))
  assert.equal(result.ok, true)
  const handle = await raw.spawnTerminal({ argv: ['bash'], cwd: '/tmp' })
  assert.equal(handle.pid, 4321)
  assert.deepEqual(seen, [4321])
  assert.notEqual(raw.spawnTerminal, marker)
})

await check('冻结实例：报 terminal-pid-not-writable，且不留任何副作用', async () => {
  const runtime = Object.freeze(new FakeRuntime())
  const result = wrapTerminalSpawn(runtime, () => undefined)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'terminal-pid-not-writable')
  assert.equal(Object.hasOwn(runtime, 'spawnTerminal'), false)
  const handle = await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp' })
  assert.equal(handle.pid, 4321)
})

await check('只读 getter：报 terminal-pid-not-writable', async () => {
  class ReadOnly {
    get spawnTerminal() {
      return async () => ({ pid: 1, done: Promise.resolve() })
    }
  }
  const runtime = new ReadOnly()
  const result = wrapTerminalSpawn(runtime, () => undefined)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'terminal-pid-not-writable')
  assert.equal(Object.hasOwn(runtime, 'spawnTerminal'), false)
})

await check('原实现失败：异常原样抛给终端，不记录', async () => {
  class Failing {
    async spawnTerminal() {
      throw new Error('boom')
    }
  }
  const runtime = new Failing()
  const seen = []
  const result = wrapTerminalSpawn(runtime, (handle) => seen.push(handle.pid))
  assert.equal(result.ok, true)
  await assert.rejects(runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp' }), /boom/)
  assert.deepEqual(seen, [])
})

await check('幂等：同一运行时包两层只生效一层', async () => {
  const runtime = new FakeRuntime()
  const calls = []
  const first = wrapTerminalSpawn(runtime, (handle) => calls.push(handle.pid))
  const second = wrapTerminalSpawn(runtime, (handle) => calls.push(handle.pid * 10))
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp' })
  assert.deepEqual(calls, [4321])
  first.dispose()
})

await check('unwrapService：代理解到真实实例，普通对象原样返回', async () => {
  const raw = new FakeRuntime()
  assert.equal(unwrapService(traceable(raw)), raw)
  assert.equal(unwrapService(raw), raw)
})

process.stdout.write('\n── terminal-probe：终端 pid / 前台进程组 → 采集器 → 注册表 ──\n')

await check('★ pid 路径：终端 pid + 前台进程组进采集器，terminal-probe 入表并压过输出扫描', async () => {
  const registry = new PortsRegistry({ verify: async () => '127.0.0.1' })
  // 先由输出扫描入表：probe 必须能把它升级成归属事实。
  await registry.assert(8080, {
    owner: 'terminal',
    label: 'web-shop · 终端',
    source: 'terminal-output',
    terminalId: 'pty-4321',
  })
  assert.equal(registry.snapshot().ports[0].source, 'terminal-output')

  const collector = fakeCollector()
  collector.state.result = {
    ok: true,
    ports: [{ port: 8080, address: '*', pid: 9001, owner: 'terminal', rootId: 'pty-4321' }],
  }
  const runtime = fakeRuntime(fakeHandle(4321, 5001))
  const detection = startTerminalPidDetection(wrappedCtx(runtime), {
    registry,
    log: silentLog,
    pollMs: 5,
    probeMs: 5,
    probeSlowMs: 5,
    probeWindowMs: 60_000,
    collector,
    configPorts: async () => [],
  })
  try {
    await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp/web-shop' })
    await waitFor(
      () => collector.calls.some((roots) => roots.some((root) => root.id === 'pty-4321' && root.pgid === 5001)),
      '终端 pid 与前台进程组进入采集器',
    )
    await waitFor(() => registry.snapshot().ports[0]?.source === 'terminal-probe', 'terminal-probe 入表')
    assert.equal(registry.snapshot().capabilities.processAttribution, 'available', '采集成功 → 归属判据可用')

    const port = registry.snapshot().ports[0]
    assert.equal(port.port, 8080)
    assert.equal(port.owner, 'terminal')
    assert.equal(port.source, 'terminal-probe')
    assert.equal(port.terminalId, 'pty-4321')
    assert.equal(port.label, 'web-shop · 终端')

    const root = collector.calls.flat().find((item) => item.id === 'pty-4321' && item.pgid === 5001)
    assert.equal(root.owner, 'terminal')
    assert.equal(root.pid, 4321)
  } finally {
    detection.stop()
  }
})

await check('官方 pid 列表：终端 pid 作为根进入采集器', async () => {
  const registry = new PortsRegistry({ verify: async () => '127.0.0.1' })
  const collector = fakeCollector()
  collector.state.result = {
    ok: true,
    ports: [{ port: 5173, address: '*', pid: 8888, owner: 'terminal', rootId: 'term-a' }],
  }
  const controller = {
    listAll: async () => [{ id: 'term-a', pid: 777, cwd: '/tmp/shop', title: 'dev' }],
  }
  const ctx = {
    get: (name) => (name === 'terminalController' ? controller : undefined),
    inject: () => () => undefined,
  }
  const detection = startTerminalPidDetection(ctx, {
    registry,
    log: silentLog,
    probeMs: 5,
    probeSlowMs: 5,
    probeWindowMs: 60_000,
    officialPollMs: 5,
    collector,
    configPorts: async () => [],
  })
  try {
    await waitFor(
      () => collector.calls.some((roots) => roots.some((root) => root.id === 'term-a' && root.pid === 777)),
      '官方终端 pid 进入采集器',
    )
    await waitFor(() => registry.snapshot().ports[0]?.source === 'terminal-probe', 'terminal-probe 入表')
    const port = registry.snapshot().ports[0]
    assert.equal(port.port, 5173)
    assert.equal(port.owner, 'terminal')
    assert.equal(port.terminalId, 'term-a')
    assert.equal(port.label, 'shop · 终端')
  } finally {
    detection.stop()
  }
})

await check('★ 采集失败 / ok:false：保留上一份、不删、不抛；恢复后继续上报', async () => {
  const registry = new PortsRegistry({ verify: async () => '127.0.0.1' })
  const collector = fakeCollector()
  collector.state.result = {
    ok: true,
    ports: [{ port: 9090, address: '*', pid: 9001, owner: 'terminal', rootId: 'pty-4321' }],
  }
  const runtime = fakeRuntime(fakeHandle(4321, 5001))
  const detection = startTerminalPidDetection(wrappedCtx(runtime), {
    registry,
    log: silentLog,
    pollMs: 5,
    probeMs: 5,
    probeSlowMs: 5,
    probeWindowMs: 60_000,
    collector,
    configPorts: async () => [],
  })
  try {
    await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp/web-shop' })
    await waitFor(() => registry.snapshot().ports.length === 1, '首轮采集入表')
    await waitFor(
      () => registry.snapshot().capabilities.processAttribution === 'available',
      '首轮采集成功 → 归属判据 available',
    )

    // 采集器明确说“这一轮失败”：不能当成空集，也不能删掉上一份。
    collector.state.result = { ok: false, ports: [{ port: 9092, address: '*', pid: 1, owner: 'terminal', rootId: 'pty-4321' }] }
    // 连续失败到阈值会把能力位标成 degraded（一次可见变化，revision +1）。
    await waitFor(
      () => registry.snapshot().capabilities.processAttribution === 'degraded',
      '持续失败后归属判据降级',
    )
    const revision = registry.snapshot().revision
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(registry.snapshot().ports.map((port) => port.port), [9090])
    assert.equal(registry.snapshot().ports[0].source, 'terminal-probe')
    assert.equal(registry.snapshot().revision, revision, '降级之后采集失败不再制造 revision 抖动')

    // 采集器直接抛错（命令不存在 / 超时）：同样静默保留。
    collector.state.fail = true
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(registry.snapshot().ports.map((port) => port.port), [9090])
    assert.equal(registry.snapshot().revision, revision, '抛错也不能制造 revision 抖动')

    // 采集恢复后继续上报新端口（失败不能让轮询停摆）。
    collector.state.fail = false
    collector.state.result = {
      ok: true,
      ports: [{ port: 9091, address: '*', pid: 9002, owner: 'terminal', rootId: 'pty-4321' }],
    }
    await waitFor(() => registry.snapshot().ports.some((port) => port.port === 9091), '恢复后继续上报')
    // 旧端口不归探测删：交给存活复验。
    assert.equal(registry.snapshot().ports.some((port) => port.port === 9090), true)
  } finally {
    detection.stop()
  }
})

await check('★ 没有可用 pid：不调采集器、不报错，输出扫描通道照常入表', async () => {
  const registry = new PortsRegistry({ verify: async () => '127.0.0.1' })
  registry.setWebServerAvailable(true)
  const collector = fakeCollector()
  const runtime = fakeRuntime(fakeHandle(-1, undefined))
  const detection = startTerminalPidDetection(wrappedCtx(runtime), {
    registry,
    log: silentLog,
    pollMs: 5,
    probeMs: 5,
    probeSlowMs: 5,
    probeWindowMs: 60_000,
    collector,
    configPorts: async () => [],
  })
  try {
    await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp/web-shop' })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(collector.calls.length, 0, 'pid ≤ 0 时不该发起采集')
    assert.deepEqual(registry.snapshot().ports, [])
    // D12：归属判据不可用时只写能力位（稳定原因码），不改 state —— 客户端不弹黄条。
    await waitFor(
      () => registry.snapshot().capabilities.processAttribution === 'degraded',
      'pid ≤ 0 时归属判据降级',
    )
    assert.equal(registry.snapshot().capabilities.processAttributionReason, 'no-pid')
    assert.equal(registry.snapshot().state, 'ready')

    // 降级不挡文本来源：输出扫描仍然能正常上报入表。
    assert.equal(
      await registry.assert(3000, {
        owner: 'terminal',
        label: 'web-shop · 终端',
        source: 'terminal-output',
        terminalId: 'pty--1',
      }),
      true,
    )
    assert.equal(registry.snapshot().ports[0].source, 'terminal-output')
  } finally {
    detection.stop()
  }
})

await check('★ D12：采集持续失败 → degraded/collector-failed，恢复后回到 available', async () => {
  const registry = new PortsRegistry({ verify: async () => '127.0.0.1' })
  registry.setWebServerAvailable(true)
  const collector = fakeCollector()
  collector.state.fail = true
  const runtime = fakeRuntime(fakeHandle(4321, 5001))
  const detection = startTerminalPidDetection(wrappedCtx(runtime), {
    registry,
    log: silentLog,
    pollMs: 5,
    probeMs: 5,
    probeSlowMs: 5,
    probeWindowMs: 60_000,
    collector,
    configPorts: async () => [],
  })
  try {
    await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp/web-shop' })
    await waitFor(
      () => registry.snapshot().capabilities.processAttribution === 'degraded',
      '连续失败后归属判据降级',
    )
    assert.equal(registry.snapshot().capabilities.processAttributionReason, 'collector-failed')
    assert.equal(registry.snapshot().state, 'ready', '能力位降级不能顺带把整块转发面标成 degraded')

    collector.state.fail = false
    collector.state.result = { ok: true, ports: [] }
    await waitFor(
      () => registry.snapshot().capabilities.processAttribution === 'available',
      '采集恢复后归属判据回到 available',
    )
    assert.equal(registry.snapshot().capabilities.processAttributionReason, null)
  } finally {
    detection.stop()
  }
})

process.stdout.write('\n── 采集器平台选择 / 轮询下限 ──\n')

await check('★ 轮询间隔纯函数：活动窗口用快档，之后不慢于采集器自己的下限', () => {
  // 快档不受采集器下限影响：终端刚活动过，D6 要求 500ms。
  assert.equal(probeIntervalMs(true, 500, 2500, 2000), 500)
  // 慢档取「配置值」与「采集器建议间隔」的较大者（Windows CIM 不能 500ms 一轮）。
  assert.equal(probeIntervalMs(false, 500, 2500, 500), 2500)
  assert.equal(probeIntervalMs(false, 500, 5, 2000), 2000, '慢档不得低于采集器的 pollIntervalMs')
  // 测试注入的假采集器没有 pollIntervalMs：不影响既有用例的慢档。
  assert.equal(probeIntervalMs(false, 500, 5, undefined), 5)
})

await check('★ 默认采集器按平台选：win32 走 netstat/CIM，绝不 spawn lsof', async () => {
  const registry = new PortsRegistry({ verify: async () => '127.0.0.1' })
  const spawns = []
  const runtime = collectorRuntime(fakeHandle(4321, 5001), spawns)
  const detection = startTerminalPidDetection(wrappedCtx(runtime), {
    registry,
    log: silentLog,
    pollMs: 5,
    probeMs: 5,
    probeSlowMs: 5,
    probeWindowMs: 60_000,
    platform: 'win32',
    configPorts: async () => [],
  })
  try {
    await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp/web-shop' })
    await waitFor(() => spawns.some((argv) => argv[0] === 'netstat'), 'Windows 采集器执行 netstat')
    assert.equal(spawns.some((argv) => argv[0] === 'lsof'), false, 'Windows 上不得 spawn lsof')
    assert.equal(spawns.some((argv) => argv[0] === 'powershell'), true, 'Windows 上应读取 CIM 进程树')
  } finally {
    detection.stop()
  }
})

await check('默认采集器按平台选：POSIX 仍走 lsof（不串到 Windows 适配）', async () => {
  const registry = new PortsRegistry({ verify: async () => '127.0.0.1' })
  const spawns = []
  const runtime = collectorRuntime(fakeHandle(4321, 5001), spawns)
  const detection = startTerminalPidDetection(wrappedCtx(runtime), {
    registry,
    log: silentLog,
    pollMs: 5,
    probeMs: 5,
    probeSlowMs: 5,
    probeWindowMs: 60_000,
    platform: 'linux',
    configPorts: async () => [],
  })
  try {
    await runtime.spawnTerminal({ argv: ['bash'], cwd: '/tmp/web-shop' })
    await waitFor(() => spawns.some((argv) => argv[0] === 'lsof'), 'POSIX 采集器执行 lsof')
    assert.equal(spawns.some((argv) => argv[0] === 'netstat'), false, 'POSIX 上不该跑 Windows 的 netstat')
  } finally {
    detection.stop()
  }
})

process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exitCode = 1
