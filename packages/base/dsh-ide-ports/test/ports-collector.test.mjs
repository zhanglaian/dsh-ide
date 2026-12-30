/**
 * POSIX 采集适配器单测：**失败一律返回空、不抛、不留副作用**。
 *
 * 用假 `ctx.subprocess` 喂录制好的真实 lsof / ps 输出，盯的是命令选择
 * （已知 pgid 走 `lsof -g`，未知 pgid 走全量表 + 进程树）和降级路径
 * （命令缺失 / 超时 / 非零退出 / 输出不认识）。
 */
import assert from 'node:assert/strict'

const lib = '../lib/'
const { collectListeningPorts, createPosixPortCollector } = await import(`${lib}collector.js`)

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

// 与 ports-attribution.test.mjs 同一批实录（macOS，2026-12-09）。
const LSOF_ALL =
  'p67770\ncnode\nf12\nn127.0.0.1:5173\nf13\nn[::1]:3000\np96824\ncjava\nf53\nn*:8080\n'
const LSOF_GROUP_96824 = 'p96824\ncjava\nf53\nn*:8080\n'
const PS_TREE = '67768 19975\n67770 67768\n96824 19975\n'

const ROOT_RUN = { owner: 'run', id: 'run_a', pid: 96824, pgid: 96824 }
const ROOT_TERM = { owner: 'terminal', id: 'term_1', pid: 67768 }

class FakeHandle {
  constructor({ text = '', exitCode = 0, pending = false }) {
    this.terminated = false
    this.collected = {
      stdout: { readFrom: () => ({ text }) },
      stderr: { readFrom: () => ({ text: '' }) },
    }
    this.done = pending
      ? new Promise((resolve) => {
          this.resolveDone = resolve
        })
      : Promise.resolve({ exitCode })
  }

  terminate() {
    this.terminated = true
    this.resolveDone?.({ exitCode: null })
  }
}

/** 按顺序应答的假子进程运行时；多出来的一次 spawn 直接报错，防止偷偷跑命令。 */
class FakeRuntime {
  constructor(responses) {
    this.responses = [...responses]
    this.calls = []
    this.handles = []
  }

  spawn(spec) {
    this.calls.push(spec)
    const response = this.responses.shift()
    if (response === undefined) throw new Error('unexpected spawn')
    if (response.spawnError === true) throw new Error('spawn ENOENT')
    const handle = new FakeHandle(response)
    this.handles.push(handle)
    return handle
  }
}

/** 取每次 spawn 的 argv，方便断言"跑了哪条命令"。 */
function argvs(runtime) {
  return runtime.calls.map((call) => call.argv)
}

process.stdout.write('\n── 命令选择 ──\n')

await check('已知 pgid：只跑 lsof -a -g，不拉全量表', async () => {
  const runtime = new FakeRuntime([{ text: LSOF_GROUP_96824 }])
  const result = await collectListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, true)
  assert.deepEqual(argvs(runtime), [
    ['lsof', '-nP', '-a', '-g', '96824', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'],
  ])
  assert.deepEqual(result.ports, [
    { port: 8080, address: '*', pid: 96824, owner: 'run', rootId: 'run_a' },
  ])
})

await check('未知 pgid：全量 lsof + ps 进程树求交，无归属端口丢弃', async () => {
  const runtime = new FakeRuntime([{ text: LSOF_ALL }, { text: PS_TREE }])
  const result = await collectListeningPorts(runtime, [ROOT_TERM])
  assert.equal(result.ok, true)
  assert.deepEqual(argvs(runtime), [
    ['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'],
    ['ps', '-Ao', 'pid=,ppid='],
  ])
  assert.deepEqual(result.ports, [
    { port: 3000, address: '::1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
    { port: 5173, address: '127.0.0.1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
  ])
})

await check('混合根：按组查一次 + 全量一次，归属不串', async () => {
  const runtime = new FakeRuntime([
    { text: LSOF_GROUP_96824 },
    { text: LSOF_ALL },
    { text: PS_TREE },
  ])
  const result = await collectListeningPorts(runtime, [ROOT_TERM, ROOT_RUN])
  assert.equal(result.ok, true)
  assert.deepEqual(argvs(runtime), [
    ['lsof', '-nP', '-a', '-g', '96824', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'],
    ['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'],
    ['ps', '-Ao', 'pid=,ppid='],
  ])
  assert.deepEqual(result.ports, [
    { port: 3000, address: '::1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
    { port: 5173, address: '127.0.0.1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
    { port: 8080, address: '*', pid: 96824, owner: 'run', rootId: 'run_a' },
  ])
})

await check('没有已知根：一次命令都不跑', async () => {
  const runtime = new FakeRuntime([])
  const result = await collectListeningPorts(runtime, [])
  assert.equal(result.ok, true)
  assert.deepEqual(result.ports, [])
  assert.equal(runtime.calls.length, 0)
})

process.stdout.write('\n── 降级：失败返回空 ──\n')

await check('命令缺失（spawn 抛错）：ok=false，不抛', async () => {
  const runtime = new FakeRuntime([{ spawnError: true }])
  const result = await collectListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
})

await check('非零退出：ok=false，不采信部分输出', async () => {
  const runtime = new FakeRuntime([{ text: 'lsof: permission denied\n', exitCode: 2 }])
  const result = await collectListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
})

await check('lsof 退出码 1 + 空输出 = 没有监听，不是失败', async () => {
  const runtime = new FakeRuntime([{ text: '', exitCode: 1 }])
  const result = await collectListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, true)
  assert.deepEqual(result.ports, [])
})

await check('超时：终止子进程并返回 ok=false', async () => {
  const runtime = new FakeRuntime([{ pending: true }])
  const result = await collectListeningPorts(runtime, [ROOT_RUN], { timeoutMs: 10 })
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
  assert.equal(runtime.handles[0].terminated, true)
})

await check('lsof 输出不认识：ok=false', async () => {
  const runtime = new FakeRuntime([{ text: 'lsof: warning: something odd\n' }])
  const result = await collectListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
})

await check('ps 输出不认识：ok=false', async () => {
  const runtime = new FakeRuntime([{ text: '' }, { text: 'PID PPID\n' }])
  const result = await collectListeningPorts(runtime, [ROOT_TERM])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
})

process.stdout.write('\n── 宿主装配 ──\n')

await check('POSIX 采集器建议轮询间隔 500ms（D6 启动窗口）', () => {
  const collector = createPosixPortCollector({ inject: () => () => undefined })
  assert.equal(collector.pollIntervalMs, 500)
})

await check('拿不到 subprocess：返回空，不抛', async () => {
  const collector = createPosixPortCollector({ inject: () => () => undefined })
  const result = await collector.collect([ROOT_RUN])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
})

await check('动态 inject 到 subprocess 后可用', async () => {
  const runtime = new FakeRuntime([{ text: LSOF_GROUP_96824 }])
  const collector = createPosixPortCollector({
    inject: (_names, callback) => {
      callback({ subprocess: runtime })
      return () => undefined
    },
  })
  const result = await collector.collect([ROOT_RUN])
  assert.equal(result.ok, true)
  assert.deepEqual(result.ports, [
    { port: 8080, address: '*', pid: 96824, owner: 'run', rootId: 'run_a' },
  ])
})

await check('stop：终止在途命令，之后不再采集', async () => {
  const runtime = new FakeRuntime([{ pending: true }])
  const collector = createPosixPortCollector(
    {
      inject: (_names, callback) => {
        callback({ subprocess: runtime })
        return () => undefined
      },
    },
    { timeoutMs: 1000 },
  )
  const pending = collector.collect([ROOT_RUN])
  await new Promise((resolve) => setTimeout(resolve, 10))
  collector.stop()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(runtime.handles[0].terminated, true)
  const after = await collector.collect([ROOT_RUN])
  assert.equal(after.ok, false)
  assert.equal(runtime.calls.length, 1)
})

process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
