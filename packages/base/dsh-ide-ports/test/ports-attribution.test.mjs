/**
 * 端口归属映射单测：**真实 `lsof -F pcn` / `ps` 输出 + 纯函数**。
 *
 * 夹具全部录自本机（macOS，2026-12-09），命令写在每段上方；不做简化改写。
 * 盯的是 D4 的四条规则：进程组命中优先、否则沿父链上溯最近根、归属不到就丢弃、
 * 多根不串。夹具里的数字（67768 bash → 67770 node，96824 java）是同一时刻
 * `ps -Ao pid=,ppid=` 与 `lsof -nP -iTCP -sTCP:LISTEN -F pcn` 的实录。
 */
import assert from 'node:assert/strict'

const lib = '../lib/'
const { attributeListeningPorts, parseLsofListeners, parseProcessTable } = await import(`${lib}attribution.js`)

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

// 实录：`lsof -nP -iTCP -sTCP:LISTEN -F pcn` 里两个监听进程（node / java）。
const LSOF_ALL =
  'p67770\n' +
  'cnode\n' +
  'f12\n' +
  'n127.0.0.1:5173\n' +
  'f13\n' +
  'n[::1]:3000\n' +
  'p96824\n' +
  'cjava\n' +
  'f53\n' +
  'n*:8080\n'

// 实录：`lsof -nP -a -g 67768 -iTCP -sTCP:LISTEN -F pcn`（bash 带起的 node）。
const LSOF_GROUP_67768 = 'p67770\ncnode\nf12\nn127.0.0.1:5173\nf13\nn[::1]:3000\n'

// 实录：`lsof -nP -a -g 96824 -iTCP -sTCP:LISTEN -F pcn`（java 自己一组）。
const LSOF_GROUP_96824 = 'p96824\ncjava\nf53\nn*:8080\n'

// 实录：`ps -Ao pid=,ppid=` 中同一时刻的三行。
const PS_TREE = '67768 19975\n67770 67768\n96824 19975\n'

const ROOT_RUN = { owner: 'run', id: 'run_a', pid: 96824, pgid: 96824 }
const ROOT_TERM = { owner: 'terminal', id: 'term_1', pid: 67768 }

process.stdout.write('\n── lsof / ps 解析（真实输出）──\n')

check('解析 lsof -F pcn：pid + 绑定地址 + 端口（含 * / 127.0.0.1 / [::1]）', () => {
  const parsed = parseLsofListeners(LSOF_ALL)
  assert.equal(parsed.recognized, true)
  assert.deepEqual(parsed.listeners, [
    { pid: 67770, address: '127.0.0.1', port: 5173 },
    { pid: 67770, address: '::1', port: 3000 },
    { pid: 96824, address: '*', port: 8080 },
  ])
})

check('解析 ps -Ao pid=,ppid=', () => {
  const parsed = parseProcessTable(PS_TREE)
  assert.equal(parsed.recognized, true)
  assert.deepEqual(parsed.processes, [
    { pid: 67768, ppid: 19975 },
    { pid: 67770, ppid: 67768 },
    { pid: 96824, ppid: 19975 },
  ])
})

check('空 lsof 输出是"没有监听"，不是"输出不认识"', () => {
  assert.deepEqual(parseLsofListeners(''), { listeners: [], recognized: true })
})

check('不认识的输出标记为 recognized=false', () => {
  assert.equal(parseLsofListeners('lsof: warning: something\n').recognized, false)
  assert.equal(parseProcessTable('PID PPID\n').recognized, false)
})

process.stdout.write('\n── 归属映射（D4）──\n')

check('进程组命中：fork 出来的子进程按 pgid 归属运行实例（多端口 + IPv6）', () => {
  const { listeners } = parseLsofListeners(LSOF_GROUP_67768)
  const ports = attributeListeningPorts({
    listeners,
    processes: [{ pid: 67770, ppid: 67768, pgid: 67768 }],
    roots: [{ owner: 'run', id: 'run_boot', pid: 67768, pgid: 67768 }],
  })
  assert.deepEqual(ports, [
    { port: 3000, address: '::1', pid: 67770, owner: 'run', rootId: 'run_boot' },
    { port: 5173, address: '127.0.0.1', pid: 67770, owner: 'run', rootId: 'run_boot' },
  ])
})

check('父链上溯：node(67770) → bash(67768) 归属终端根；无根的 *:8080 被丢弃', () => {
  const { listeners } = parseLsofListeners(LSOF_ALL)
  const { processes } = parseProcessTable(PS_TREE)
  const ports = attributeListeningPorts({ listeners, processes, roots: [ROOT_TERM] })
  assert.deepEqual(ports, [
    { port: 3000, address: '::1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
    { port: 5173, address: '127.0.0.1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
  ])
})

check('多根不串：8080 归运行实例，5173/3000 归终端（与根顺序无关）', () => {
  const { listeners } = parseLsofListeners(`${LSOF_ALL}${LSOF_GROUP_96824}`)
  const { processes } = parseProcessTable(PS_TREE)
  const reordered = attributeListeningPorts({ listeners, processes, roots: [ROOT_TERM, ROOT_RUN] })
  const natural = attributeListeningPorts({ listeners, processes, roots: [ROOT_RUN, ROOT_TERM] })
  assert.deepEqual(reordered, natural)
  assert.deepEqual(natural, [
    { port: 3000, address: '::1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
    { port: 5173, address: '127.0.0.1', pid: 67770, owner: 'terminal', rootId: 'term_1' },
    { port: 8080, address: '*', pid: 96824, owner: 'run', rootId: 'run_a' },
  ])
})

check('进程组命中优先于父链：node 的组根赢过同一条父链上的外层根', () => {
  const { listeners } = parseLsofListeners(LSOF_GROUP_67768)
  const ports = attributeListeningPorts({
    listeners,
    processes: [{ pid: 67770, ppid: 67768, pgid: 67768 }],
    roots: [
      { owner: 'run', id: 'run_outer', pid: 19975 },
      { owner: 'run', id: 'run_boot', pid: 67768, pgid: 67768 },
    ],
  })
  assert.deepEqual(
    ports.map((entry) => entry.rootId),
    ['run_boot', 'run_boot'],
  )
})

check('最近的根优先：bash 自己也是根时，node 归 bash 而不是外层根', () => {  const { listeners } = parseLsofListeners(LSOF_GROUP_67768)
  const { processes } = parseProcessTable(PS_TREE)
  const ports = attributeListeningPorts({
    listeners,
    processes,
    roots: [
      { owner: 'run', id: 'run_outer', pid: 19975 },
      ROOT_TERM,
    ],
  })
  assert.deepEqual(
    ports.map((entry) => entry.rootId),
    ['term_1', 'term_1'],
  )
})

check('同一端口的重复监听行只产出一条（确定性选择）', () => {
  const listeners = [
    { pid: 67770, address: '127.0.0.1', port: 5173 },
    { pid: 67770, address: '::1', port: 5173 },
  ]
  const ports = attributeListeningPorts({
    listeners,
    processes: [{ pid: 67770, ppid: 67768 }],
    roots: [ROOT_TERM],
  })
  assert.equal(ports.length, 1)
  assert.equal(ports[0].port, 5173)
  assert.equal(ports[0].address, '127.0.0.1')
})

check('没有任何已知根时不产出', () => {
  const { listeners } = parseLsofListeners(LSOF_ALL)
  const { processes } = parseProcessTable(PS_TREE)
  assert.deepEqual(attributeListeningPorts({ listeners, processes, roots: [] }), [])
})

process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
