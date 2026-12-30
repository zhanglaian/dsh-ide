/**
 * Windows 采集适配单测：**系统自带工具的录制输出 + 纯函数**。
 *
 * 录制来源（本机没有 Windows 真机，夹具是 Windows 10/11 系统工具的标准输出形态，
 * 含 CRLF / 英文表头 / PowerShell CSV 头）：
 *
 * ```powershell
 * netstat -ano -p tcp
 * Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Csv -NoTypeInformation
 * wmic process get ProcessId,ParentProcessId
 * ```
 *
 * 盯的是 D11：netstat 只取 LISTENING + PID；CIM 取父子关系、wmic 兜底；归属复用
 * `attributeListeningPorts`（Windows 没有进程组，只走 ppid 树）；工具缺失/失败时
 * `ok: false`，调用方保留上一份快照。
 */
import assert from 'node:assert/strict'

const lib = '../lib/'
const { collectWindowsListeningPorts, createWindowsPortCollector, parseCimProcessTable, parseNetstatListeners, parseWmicProcessTable } =
  await import(`${lib}windows.js`)
const { createPortCollector } = await import(`${lib}platform.js`)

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

// 标准 `netstat -ano -p tcp` 输出（Windows 10/11，英文表头；CRLF）。
const NETSTAT = [
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1108',
  '  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4',
  '  TCP    127.0.0.1:5939         0.0.0.0:0              LISTENING       5000',
  '  TCP    127.0.0.1:5173         127.0.0.1:50123        ESTABLISHED     67770',
  '  TCP    [::]:135               [::]:0                 LISTENING       1108',
  '  TCP    [::1]:3000             [::]:0                 LISTENING       67770',
  '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       67770',
  '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       99001',
  '  TCP    [::]:8080              [::]:0                 LISTENING       99001',
].join('\r\n')

// 标准 CIM CSV（`ConvertTo-Csv -NoTypeInformation`；属性顺序 = Select-Object 顺序）。
const CIM_CSV = [
  '"ProcessId","ParentProcessId"',
  '"0","0"',
  '"4","0"',
  '"700","4"',
  '"1108","700"',
  '"5000","1108"',
  '"67770","5000"',
  '"96824","5000"',
  '"99001","96824"',
].join('\r\n')

// `wmic process get ProcessId,ParentProcessId` 的表格输出（表头按属性名字母序）。
const WMIC = [
  'ParentProcessId  ProcessId  ',
  '0                0          ',
  '0                4          ',
  '700              1108       ',
  '1108             5000       ',
  '5000             67770      ',
  '5000             96824      ',
  '96824            99001      ',
  '',
].join('\r\n')

process.stdout.write('\n── Windows 输出解析 ──\n')

await check('解析 netstat -ano -p tcp：只认 LISTENING，取本地地址 + PID', () => {
  const parsed = parseNetstatListeners(NETSTAT)
  assert.equal(parsed.recognized, true)
  assert.deepEqual(parsed.listeners, [
    { pid: 1108, address: '*', port: 135 },
    { pid: 4, address: '*', port: 445 },
    { pid: 5000, address: '127.0.0.1', port: 5939 },
    { pid: 1108, address: '*', port: 135 },
    { pid: 67770, address: '::1', port: 3000 },
    { pid: 67770, address: '127.0.0.1', port: 5173 },
    { pid: 99001, address: '*', port: 8080 },
    { pid: 99001, address: '*', port: 8080 },
  ])
})

await check('本地化表头不影响解析（行首是 TCP 就能读）', () => {
  const text = ['活动连接', '', '  协议  本地地址  外部地址  状态  PID', '  TCP    127.0.0.1:8081  0.0.0.0:0  LISTENING  96824'].join(
    '\r\n',
  )
  const parsed = parseNetstatListeners(text)
  assert.equal(parsed.recognized, true)
  assert.deepEqual(parsed.listeners, [{ pid: 96824, address: '127.0.0.1', port: 8081 }])
})

await check('netstat 输出不认识（命令报错正文）标记 recognized=false', () => {
  assert.equal(parseNetstatListeners('netstat: option requires an argument\n').recognized, false)
  assert.equal(parseNetstatListeners('').recognized, false)
})

await check('解析 CIM CSV：ProcessId / ParentProcessId（CRLF + BOM 也能读）', () => {
  const parsed = parseCimProcessTable(`\uFEFF${CIM_CSV}`)
  assert.equal(parsed.recognized, true)
  assert.deepEqual(parsed.processes, [
    { pid: 0, ppid: 0 },
    { pid: 4, ppid: 0 },
    { pid: 700, ppid: 4 },
    { pid: 1108, ppid: 700 },
    { pid: 5000, ppid: 1108 },
    { pid: 67770, ppid: 5000 },
    { pid: 96824, ppid: 5000 },
    { pid: 99001, ppid: 96824 },
  ])
})

await check('CIM 输出没有表头 / 空输出标记 recognized=false', () => {
  assert.equal(parseCimProcessTable('').recognized, false)
  assert.equal(parseCimProcessTable('Get-CimInstance : Access denied\r\n').recognized, false)
  assert.equal(parseCimProcessTable('"ProcessId","ParentProcessId"\r\n').recognized, false)
})

await check('解析 wmic 表格：表头按属性名找列，不依赖固定顺序', () => {
  const parsed = parseWmicProcessTable(WMIC)
  assert.equal(parsed.recognized, true)
  assert.deepEqual(parsed.processes, [
    { pid: 0, ppid: 0 },
    { pid: 4, ppid: 0 },
    { pid: 1108, ppid: 700 },
    { pid: 5000, ppid: 1108 },
    { pid: 67770, ppid: 5000 },
    { pid: 96824, ppid: 5000 },
    { pid: 99001, ppid: 96824 },
  ])
})

await check('wmic 无实例 / 表头缺失标记 recognized=false', () => {
  assert.equal(parseWmicProcessTable('No Instance(s) Available.\r\n').recognized, false)
  assert.equal(parseWmicProcessTable('').recognized, false)
})

process.stdout.write('\n── 采集：netstat + CIM ──\n')

const NETSTAT_ARGV = ['netstat', '-ano', '-p', 'tcp']
const CIM_ARGV = [
  'powershell',
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Csv -NoTypeInformation',
]
const WMIC_ARGV = ['wmic', 'process', 'get', 'ProcessId,ParentProcessId']

const ROOT_RUN = { owner: 'run', id: 'run_a', pid: 96824 }
const ROOT_TERM = { owner: 'terminal', id: 'term_1', pid: 67770 }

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

/** 按顺序应答的假子进程运行时；多出来的 spawn 直接报错。 */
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

await check('两个根：netstat 一次 + CIM 一次，按 ppid 树归属、归属不到丢弃', async () => {
  const runtime = new FakeRuntime([{ text: NETSTAT }, { text: CIM_CSV }])
  const result = await collectWindowsListeningPorts(runtime, [ROOT_TERM, ROOT_RUN])
  assert.equal(result.ok, true)
  assert.deepEqual(argvs(runtime), [NETSTAT_ARGV, CIM_ARGV])
  assert.deepEqual(result.ports, [
    { port: 3000, address: '::1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
    { port: 5173, address: '127.0.0.1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
    { port: 8080, address: '*', pid: 99001, owner: 'run', rootId: 'run_a' },
  ])
})

await check('CIM 不可用（spawn 抛错）→ wmic 兜底，命令与归属不变', async () => {
  const runtime = new FakeRuntime([{ text: NETSTAT }, { spawnError: true }, { text: WMIC }])
  const result = await collectWindowsListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, true)
  assert.deepEqual(argvs(runtime), [NETSTAT_ARGV, CIM_ARGV, WMIC_ARGV])
  assert.deepEqual(result.ports, [
    { port: 8080, address: '*', pid: 99001, owner: 'run', rootId: 'run_a' },
  ])
})

await check('CIM 输出不认识（如 PS 报错退出）→ 仍然走 wmic', async () => {
  const runtime = new FakeRuntime([{ text: NETSTAT }, { text: 'Get-CimInstance : Access denied\r\n', exitCode: 1 }, { text: WMIC }])
  const result = await collectWindowsListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, true)
  assert.equal(argvs(runtime).length, 3)
})

await check('CIM 与 wmic 都不可用：ok=false（归属判据关闭），不抛', async () => {
  const runtime = new FakeRuntime([{ text: NETSTAT }, { spawnError: true }, { spawnError: true }])
  const result = await collectWindowsListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
})

await check('netstat 失败：ok=false，不再跑进程表', async () => {
  const runtime = new FakeRuntime([{ spawnError: true }])
  const result = await collectWindowsListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
  assert.equal(runtime.calls.length, 1)
})

await check('netstat 输出不认识：ok=false（不当成"没有端口"）', async () => {
  const runtime = new FakeRuntime([{ text: 'netstat: option requires an argument\n', exitCode: 1 }])
  const result = await collectWindowsListeningPorts(runtime, [ROOT_RUN])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
})

await check('没有 Windows 根（空根 / 只有 pgid）：零命令，ok=true', async () => {
  const empty = new FakeRuntime([])
  assert.deepEqual(await collectWindowsListeningPorts(empty, []), { ok: true, ports: [] })
  const pgidOnly = new FakeRuntime([])
  assert.deepEqual(await collectWindowsListeningPorts(pgidOnly, [{ owner: 'run', id: 'run_pgid', pgid: 96824 }]), {
    ok: true,
    ports: [],
  })
  assert.equal(empty.calls.length + pgidOnly.calls.length, 0)
})

await check('拿不到 subprocess：ok=false，不抛', async () => {
  const result = await collectWindowsListeningPorts(undefined, [ROOT_RUN])
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
})

await check('超时：终止子进程并返回 ok=false', async () => {
  const runtime = new FakeRuntime([{ pending: true }])
  const result = await collectWindowsListeningPorts(runtime, [ROOT_RUN], { timeoutMs: 10 })
  assert.equal(result.ok, false)
  assert.deepEqual(result.ports, [])
  assert.equal(runtime.handles[0].terminated, true)
})

process.stdout.write('\n── 宿主装配与平台选择 ──\n')

/** 最小假上下文：动态 inject 立刻给 subprocess。 */
function fakeContext(runtime) {
  return {
    inject: (_names, callback) => {
      callback({ subprocess: runtime })
      return () => undefined
    },
  }
}

await check('Windows 采集器：动态 inject 到 subprocess 后可用', async () => {
  const runtime = new FakeRuntime([{ text: NETSTAT }, { text: CIM_CSV }])
  const collector = createWindowsPortCollector(fakeContext(runtime))
  assert.equal(collector.pollIntervalMs, 2000)
  const result = await collector.collect([ROOT_RUN])
  assert.equal(result.ok, true)
  assert.deepEqual(result.ports, [{ port: 8080, address: '*', pid: 99001, owner: 'run', rootId: 'run_a' }])
})

await check('Windows 采集器 stop：终止在途命令，之后不再采集', async () => {
  const runtime = new FakeRuntime([{ pending: true }])
  const collector = createWindowsPortCollector(fakeContext(runtime), { timeoutMs: 1000 })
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

await check('平台工厂：win32 走 netstat/CIM（2s），POSIX 仍是 lsof（500ms）', async () => {
  const winRuntime = new FakeRuntime([{ text: NETSTAT }, { text: CIM_CSV }])
  const win = createPortCollector(fakeContext(winRuntime), {}, 'win32')
  assert.equal(win.pollIntervalMs, 2000)
  const winResult = await win.collect([ROOT_RUN])
  assert.equal(winResult.ok, true)
  assert.deepEqual(argvs(winRuntime)[0], NETSTAT_ARGV)

  const lsofGroup = 'p99001\ncjava\nf53\nn*:8080\n'
  const posixRuntime = new FakeRuntime([{ text: lsofGroup }])
  const posix = createPortCollector(fakeContext(posixRuntime), {}, 'darwin')
  assert.equal(posix.pollIntervalMs, 500)
  const posixResult = await posix.collect([{ owner: 'run', id: 'run_a', pid: 96824, pgid: 96824 }])
  assert.equal(posixResult.ok, true)
  assert.deepEqual(posixResult.ports, [{ port: 8080, address: '*', pid: 99001, owner: 'run', rootId: 'run_a' }])
  assert.equal(argvs(posixRuntime)[0][0], 'lsof')
})

process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
