/**
 * 端到端（票 04）：**真进程** → 运行实例 → 端口注册表 → 停止移除。
 *
 * 这条测试不造端口数据，也不假 lsof：它真的 spawn 一个监听回环端口的 Node
 * 服务，让它经过生产链路
 *
 *   RunRegistry.start → RunInstance（pid 探测壳 + 每 500ms `lsof -g` 反查）
 *     → RunRegistry.liveRecords() → 端口注册表 syncRuns
 *     → PortsRegistry.snapshot()（TCP 实测回环通过才入表）
 *
 * 只有两处是测试替身：
 * - `ctx.subprocess`：测试里没有 DSH 宿主，按 `dsh-subprocess` 的最小契约用
 *   `node:child_process` 真起进程；每次 spawn 都**新开进程组**（`detached`），
 *   与 provider 的行为一致 —— 否则 `lsof -g <组长 pid>` 一条都查不到。
 * - `ctx` / `webServer`：`startPortsModule` 本来就是「单测可直接装配」的出口；
 *   这里只给它 `effect` / `inject` / `get` 的空实现，路由与终端侦测按缺席降级。
 *
 * 跨包那段 `reportRunRecords` 只是 `active.syncRuns(records)` 的转发（见
 * ports 包 `index.ts`），所以这里订阅 `RunRegistry.onChange` 后调用同一个
 * `handle.syncRuns(runs.liveRecords())` —— 与 runs 的 service.ts 传的是同一份
 * 载荷「活着的 run 记录」。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const lib = '../lib/'
const { RunRegistry } = await import(`${lib}registry.js`)
const { startPortsModule } = await import('@zhangzhian/dsh-ide-ports')

let passed = 0
let failed = 0
let skipped = 0

/**
 * 跑一条（可异步的）断言。
 * @param {string} name - 断言名。
 * @param {() => any} fn - 断言体。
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

/** 运行注册表默认值（照抄服务端 `defaults()` 的形状）。 */
const DEFAULTS = {
  logMaxBytes: 256 * 1024,
  logSpillBytes: 0,
  graceMs: 3000,
  maxConcurrentRuns: 4,
  middlewareReadyMs: 2000,
}

/**
 * 真正的服务进程：监听 127.0.0.1 的随机端口，打印端口后保持运行。
 *
 * 端口由内核分配（`listen(0)`），测试不知道它 —— 必须由注册表自己反查出来。
 */
const SERVER_SCRIPT =
  "const http = require('node:http');" +
  "const server = http.createServer((req, res) => res.end('ok'));" +
  "server.listen(0, '127.0.0.1', () => console.log('e2e-listening ' + server.address().port));"

/**
 * 会换端口的服务：先监听端口 A，看到触发文件后关掉 A、改监听端口 B。
 *
 * 这是 dev 重启的等价物（同一个进程组，端口换了）—— 用来证明旧端口会被
 * 存活复验收掉、新端口会被反查出来。
 */
const SWITCH_SERVER_SCRIPT =
  "const http = require('node:http');" +
  "const fs = require('node:fs');" +
  'const trigger = process.argv[1];' +
  'function listen(tag, next) {' +
  "  const server = http.createServer((req, res) => res.end('ok'));" +
  "  server.listen(0, '127.0.0.1', () => { console.log(tag + ' ' + server.address().port); if (next) next(server); });" +
  '  return server;' +
  '}' +
  "const first = listen('e2e-first');" +
  'const timer = setInterval(() => {' +
  '  if (!fs.existsSync(trigger)) return;' +
  '  clearInterval(timer);' +
  "  first.close(() => { listen('e2e-second'); });" +
  '}, 50);'

/**
 * 日志里带 Spring Boot 启动行的服务：**先打印端口行，1.2s 后才真的监听**。
 *
 * 这个 1.2s 是刻意的：日志每 200ms 扫一次、进程组反查每 500ms 一次，真实
 * Spring Boot 里日志行几乎总是先被认到；把监听往后放，就能稳定复现那个顺序，
 * 而不是靠时序碰运气。端口由测试预留后经 argv 传进来。
 */
const LOGGED_SERVER_SCRIPT =
  "const http = require('node:http');" +
  'const port = Number(process.argv[1]);' +
  "console.log('Tomcat started on port(s): ' + port + ' (http)');" +
  'setTimeout(() => {' +
  "  const server = http.createServer((req, res) => res.end('ok'));" +
  "  server.listen(port, '127.0.0.1', () => console.log('e2e-listening ' + port));" +
  '}, 1200);'

/**
 * 造一个**真 spawn** 的 `ctx.subprocess`。
 *
 * 契约形状照 `@deepseek-ai/dsh-subprocess` 的 `SubprocessHandle`：`done` /
 * `terminate` / `waitForExit` / `collected.{stdout,stderr}.readFrom(offset)`。
 * 每次 spawn 都 `detached: true`（= 新进程组），复用 provider 的行为，
 * 这样 pid 探测壳里的 `$$` 同时是组长 pid，`lsof -g` 才有意义。
 * @returns {{ subprocess: object, spawns: string[][], cleanup: () => void }} 适配器。
 */
function realSubprocess() {
  const children = new Set()
  const spawns = []
  const subprocess = {
    spawn(options) {
      const argv = [...options.argv]
      spawns.push(argv)
      const child = spawn(argv[0], argv.slice(1), {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}) },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      children.add(child)
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString()
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
      })
      const done = new Promise((resolve) => {
        child.on('close', (exitCode, signal) => {
          children.delete(child)
          resolve({ exitCode, signal })
        })
      })
      const killGroup = (signal) => {
        try {
          process.kill(-child.pid, signal)
        } catch {
          try {
            child.kill(signal)
          } catch {
            // 已经退出：什么都没得杀
          }
        }
      }
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate() {
          killGroup('SIGTERM')
        },
        async waitForExit() {
          await done
          return true
        },
        collected: {
          stdout: {
            readFrom(offset) {
              return { text: stdout.slice(offset), nextOffset: stdout.length, lossy: false }
            },
          },
          stderr: {
            readFrom(offset) {
              return { text: stderr.slice(offset), nextOffset: stderr.length, lossy: false }
            },
          },
        },
      }
    },
  }
  return {
    subprocess,
    spawns,
    cleanup() {
      for (const child of children) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {
            // 已经退出
          }
        }
      }
      children.clear()
    },
  }
}

/**
 * 装配端口注册表模块（`startPortsModule` 是 ports 包给单测留的入口）。
 *
 * 没有 DSH 宿主：`effect` 立即执行并收集清理函数；`inject` 的服务都不存在，
 * 回调不执行（与真实 cordis 的「服务缺席就等着」一致）；`get` 恒为 undefined。
 * @returns {{ registry: object, syncRuns: Function, stop: Function }} 句柄。
 */
function startRegistryModule() {
  const disposers = []
  const ctx = {
    get: () => undefined,
    inject: () => () => undefined,
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  const handle = startPortsModule(ctx, { log: { debug: () => {} } })
  return {
    registry: handle.registry,
    syncRuns: (records) => handle.syncRuns(records),
    stop() {
      handle.stop()
      for (const dispose of disposers.reverse()) {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
}

/**
 * 轮询等到条件成立。
 * @param {() => boolean} predicate - 条件。
 * @param {{ timeoutMs?: number, label: string }} options - 超时与描述。
 * @returns {Promise<void>} 超时抛错。
 */
async function waitFor(predicate, options) {
  const timeoutMs = options.timeoutMs ?? 15_000
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out after ${String(timeoutMs)}ms waiting for ${options.label}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/**
 * 预留一个回环端口（绑定后立刻释放），给「日志先报端口、稍后才监听」的夹具用。
 * @returns {Promise<number>} 端口号。
 */
function reservePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** 当前平台能不能做这条 POSIX 真进程 E2E（Windows 的反查在票 09，用 netstat）。 */
async function posixProbeAvailable() {
  if (process.platform === 'win32') return 'Windows 没有 lsof（票 09 走 netstat）'
  try {
    const { execFileSync } = await import('node:child_process')
    execFileSync('lsof', ['-v'], { stdio: 'ignore' })
    return undefined
  } catch {
    return '本机没有可用的 lsof'
  }
}

/**
 * 起一套完整的端到端场景：真进程适配器 + 运行注册表 + 端口注册表 + 桥接订阅。
 *
 * 桥接与 runs 的 `service.ts` 同形：`onChange → liveRecords() → syncRuns`，
 * 载荷只含活着的记录（停止后自动从 desired 里消失）。
 * @returns {Promise<object>} 场景句柄（含 `cleanup`）。
 */
async function startScenario() {
  const runs = new RunRegistry()
  const ports = startRegistryModule()
  const adapter = realSubprocess()
  const ctx = { subprocess: adapter.subprocess }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ports-e2e-'))
  const off = runs.onChange(() => ports.syncRuns(runs.liveRecords()))
  ports.syncRuns(runs.liveRecords())
  return {
    runs,
    ports,
    ctx,
    dir,
    /**
     * 起一条监听随机回环端口的 Node 服务。
     * @param {readonly string[]} argv - 子进程 argv（POSIX 上外层还会包 pid 探测壳）。
     * @param {string} label - 运行实例名。
     * @returns {object} 启动结果。
     */
    startListening(argv, label = 'e2e · listening service') {
      return runs.start(ctx, { label, kind: 'node', module: '.', argv, cwd: dir }, DEFAULTS)
    },
    async cleanup() {
      off()
      await runs.stopAll(ctx)
      ports.stop()
      adapter.cleanup()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

const unavailable = await posixProbeAvailable()

if (unavailable !== undefined) {
  skipped += 1
  process.stdout.write(`\n── 端到端（跳过）：${unavailable} ──\n`)
} else {
  process.stdout.write('\n── 端到端：真进程监听 → 运行实例 → 注册表快照 ──\n')

  await check('★ 真进程的端口进入注册表：source=run-probe、带 runId/label、只有一条', async () => {
    const scenario = await startScenario()
    try {
      const started = scenario.startListening([process.execPath, '-e', SERVER_SCRIPT])
      assert.equal(started.ok, true, started.reason)
      const runId = started.run.id

      await waitFor(() => scenario.ports.registry.snapshot().ports.length > 0, {
        label: 'a probed port to enter the registry',
      })
      const snapshot = scenario.ports.registry.snapshot()
      assert.equal(snapshot.ports.length, 1, `the run listens on exactly one port: ${JSON.stringify(snapshot.ports)}`)
      const entry = snapshot.ports[0]
      assert.equal(entry.owner, 'run')
      assert.equal(entry.source, 'run-probe')
      assert.equal(entry.label, 'e2e · listening service')
      assert.equal(entry.runId, runId)
      assert.ok(entry.host === '127.0.0.1' || entry.host === '::1', `unexpected host: ${entry.host}`)

      // `liveRecords()` 必须把端口带给桥接（否则注册表根本看不到 probe 结果）。
      const live = scenario.runs.liveRecords()
      assert.equal(live.length, 1)
      assert.ok(
        live[0].ports.some((port) => port.port === entry.port && port.source === 'probe'),
        `liveRecords() missed the probed port: ${JSON.stringify(live[0].ports)}`,
      )

      // 端口只报一次：再跑两轮 500ms 反查也不能多出条目或抖动 revision。
      const revision = snapshot.revision
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const later = scenario.ports.registry.snapshot()
      assert.equal(later.ports.length, 1, `duplicate port records: ${JSON.stringify(later.ports)}`)
      assert.equal(later.revision, revision, 're-reporting the same port must not bump the revision')
    } finally {
      await scenario.cleanup()
    }
  })

  await check('★ 日志先认出端口、反查随后确认：只留一条且来源升级为 run-probe', async () => {
    const expectedPort = await reservePort()
    const scenario = await startScenario()
    try {
      const started = scenario.startListening(
        [process.execPath, '-e', LOGGED_SERVER_SCRIPT, String(expectedPort)],
        'e2e · spring-like',
      )
      assert.equal(started.ok, true, started.reason)

      // 先落定「日志那份线索已经进记录」—— 此刻进程还没监听，反查不可能先看到它。
      await waitFor(() => scenario.runs.liveRecords()[0]?.ports.some((port) => port.source === 'log'), {
        timeoutMs: 1000,
        label: 'the Spring Boot log line to be parsed before the socket listens',
      })

      // 反查确认同一个端口后，注册表必须按归属事实（run-probe）入表。
      // （监听一开，日志那份线索会先短暂入表成 run-log；反查下一轮就升级它。）
      await waitFor(
        () => scenario.ports.registry.snapshot().ports.some((port) => port.source === 'run-probe'),
        { label: 'the probe to upgrade the log-sourced port' },
      )
      const snapshot = scenario.ports.registry.snapshot()
      assert.equal(snapshot.ports.length, 1, `one registry record for the port: ${JSON.stringify(snapshot.ports)}`)
      const entry = snapshot.ports[0]
      assert.equal(entry.port, expectedPort)
      assert.equal(entry.source, 'run-probe')
      assert.equal(entry.runId, started.run.id)
      assert.equal(entry.label, 'e2e · spring-like')

      // 同一实例只留一条：反查不能给同一个端口再插一条，来源要就地升级。
      const ports = scenario.runs.liveRecords()[0].ports
      const matches = ports.filter((port) => port.port === expectedPort)
      assert.equal(matches.length, 1, `one port record per instance: ${JSON.stringify(ports)}`)
      assert.equal(matches[0].source, 'probe', `probe must upgrade the log clue: ${JSON.stringify(matches[0])}`)
    } finally {
      await scenario.cleanup()
    }
  })

  await check('★ 停止运行实例后端口从快照移除（桥接驱动，不靠存活复验）', async () => {
    const scenario = await startScenario()
    try {
      const started = scenario.startListening([process.execPath, '-e', SERVER_SCRIPT])
      assert.equal(started.ok, true, started.reason)
      await waitFor(() => scenario.ports.registry.snapshot().ports.length === 1, {
        label: 'the probed port to enter the registry',
      })

      // 关掉 2s 存活复验：移除只能来自 run 桥接（syncRuns([])），
      // 否则本断言会等不到 —— 这正是「run 停了规则该收」的判据。
      scenario.ports.registry.stop()
      const stopped = await scenario.runs.stop(scenario.ctx, started.run.id)
      assert.equal(stopped.ok, true, stopped.reason)
      assert.equal(scenario.runs.liveRecords().length, 0, 'the stopped run must leave liveRecords()')

      await waitFor(() => scenario.ports.registry.snapshot().ports.length === 0, {
        timeoutMs: 1500,
        label: 'the bridge to remove the stopped run port',
      })
    } finally {
      await scenario.cleanup()
    }
  })

  await check('★ 换端口：新端口出现，旧端口由存活复验移除', async () => {
    const scenario = await startScenario()
    try {
      const trigger = join(scenario.dir, 'switch-port.trigger')
      const started = scenario.startListening([process.execPath, '-e', SWITCH_SERVER_SCRIPT, trigger], 'e2e · dev restart')
      assert.equal(started.ok, true, started.reason)
      await waitFor(() => scenario.ports.registry.snapshot().ports.length === 1, {
        label: 'the first port to enter the registry',
      })
      const firstPort = scenario.ports.registry.snapshot().ports[0].port

      await writeFile(trigger, 'switch\n')
      await waitFor(
        () => scenario.ports.registry.snapshot().ports.some((entry) => entry.port !== firstPort),
        { label: 'the second port to enter the registry' },
      )
      const secondPort = scenario.ports.registry.snapshot().ports.find((entry) => entry.port !== firstPort).port

      // 旧端口确实不再监听：连续两轮存活复验各失败一次 → 移除。
      // （record.ports 仍记着旧端口，所以这一步只能由 TCP 复验决定。）
      await scenario.ports.registry.tick()
      await scenario.ports.registry.tick()

      const snapshot = scenario.ports.registry.snapshot()
      assert.deepEqual(
        snapshot.ports.map((entry) => entry.port),
        [secondPort],
        `old port must be gone, new port kept: ${JSON.stringify(snapshot.ports)}`,
      )
      const entry = snapshot.ports[0]
      assert.equal(entry.source, 'run-probe')
      assert.equal(entry.runId, started.run.id)
      assert.equal(entry.label, 'e2e · dev restart')

      // 后续每轮反查都会继续上报旧端口（record.ports 是累积的）：TCP 不通就不能复活。
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const later = scenario.ports.registry.snapshot()
      assert.deepEqual(
        later.ports.map((port) => port.port),
        [secondPort],
        `a dead port must not come back: ${JSON.stringify(later.ports)}`,
      )
    } finally {
      await scenario.cleanup()
    }
  })
}

process.stdout.write(
  `\n${String(passed)} passed, ${String(failed)} failed${skipped === 0 ? '' : `, ${String(skipped)} skipped`}\n`,
)
if (failed > 0) process.exitCode = 1
