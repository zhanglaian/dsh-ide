/**
 * 阶段 4 单测：run 生命周期的**纯逻辑**。
 *
 * 覆盖的都是有真实行为约束、且踩过坑的地方：
 * - lsof 输出的解析（`-F pcn` 的格式是实测出来的，不是猜的）
 * - 日志模式识别（拿真实 Spring Boot 输出行做样本）
 * - 存储记录的二次校验（"坏记录读出来是缺失，不报错"）
 * - ★ 日志按**游标**读而不是读走就删（两个页签会互相吞噬，这是修过的 bug）
 * - lossy 时客户端要替换而不是追加
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

const lib = '../lib/'
const { parseLsofFields, portOfListenName } = await import(`${lib}probe/port.js`)
const { readLogFacts, mergeFacts } = await import(`${lib}probe/log.js`)
const { reviveRecord, runSchema, MAX_HISTORY } = await import(`${lib}store.js`)
const { wrapArgv, spawnArgvOf, WINDOWS_PID_SHELL, loginShell, RunInstance, checkLaunchSize, launchSizeBudget, spawnEnvOf, nextPortPollMs } = await import(
  `${lib}instance.js`,
)
const { makeRunId, RunRegistry } = await import(`${lib}registry.js`)
const {
  appendChunk,
  joinSubpath,
  portMismatch,
  formatBytes,
  STATUS_TEXT,
  commandLine,
  formatCommand,
  isTerminal,
  originOf,
  startOriginOf,
  initialLogOf,
  runSignature,
  UNKNOWN_RUN_ORIGIN,
} = await import(`${lib}view.js`)
const { RunQueue, isSettled } = await import(`${lib}orchestrator.js`)
const {
  ROUTED_WINDOW_IDS,
  configIdOfSlot,
  inferRunMode,
  isRunMode,
  routeOfRun,
  routeRunWindow,
  serviceMemberRuns,
  slotGroupsOf,
  slotKeyOf,
  windowRunsOf,
} = await import(`${lib}routing.js`)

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

/**
 * 跑一条**异步**断言（票 06 的 `startReplacing` 要等旧进程退出）。
 * @param name - 断言名。
 * @param fn - 断言体（返回 Promise）。
 * @returns 完成信号。
 */
async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

process.stdout.write('\n── lsof 输出解析（真实格式，见 §6.2 验证 3）──\n')

// 实测输出：`lsof -nP -iTCP -sTCP:LISTEN -a -g 30039 -F pcn`
const REAL_LSOF = 'p30039\ncnode\nf12\nn*:18099\n'
check('解析真实 lsof -F pcn 输出', () => {
  const entries = parseLsofFields(REAL_LSOF)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].pid, 30039)
  assert.equal(entries[0].command, 'node')
  assert.deepEqual(entries[0].ports, [18099])
})

check('多个进程、多个端口', () => {
  const entries = parseLsofFields('p100\ncjava\nf1\nn*:8081\nf2\nn127.0.0.1:9090\np200\ncnode\nf3\nn*:3000\n')
  assert.equal(entries.length, 2)
  assert.deepEqual(entries[0].ports, [8081, 9090])
  assert.deepEqual(entries[1].ports, [3000])
})

check('同一进程重复端口只留一个', () => {
  const entries = parseLsofFields('p1\ncjava\nf1\nn*:8081\nf2\nn[::1]:8081\n')
  assert.deepEqual(entries[0].ports, [8081])
})

check('空输出 → 空数组（lsof 无匹配时退出码 1、stdout 为空）', () => {
  assert.deepEqual(parseLsofFields(''), [])
  assert.deepEqual(parseLsofFields('\n'), [])
})

check('只保留有端口的进程（无端口的行不该产出条目）', () => {
  assert.deepEqual(parseLsofFields('p1\ncbash\nf1\nn/tmp/sock\n'), [])
})

check('端口解析：IPv4 / IPv6 / 带 (LISTEN) 后缀', () => {
  assert.equal(portOfListenName('*:8081'), 8081)
  assert.equal(portOfListenName('127.0.0.1:8081'), 8081)
  assert.equal(portOfListenName('[::1]:8081'), 8081)
  assert.equal(portOfListenName('*:8081 (LISTEN)'), 8081)
})

check('端口解析：非法输入返回 undefined', () => {
  assert.equal(portOfListenName('nonsense'), undefined)
  assert.equal(portOfListenName('*:0'), undefined)
  assert.equal(portOfListenName('*:99999'), undefined)
  assert.equal(portOfListenName('*:abc'), undefined)
})

process.stdout.write('\n── 日志模式识别（真实 Spring Boot 3.1.5 输出行）──\n')

check('认出 Spring Boot 启动完成', () => {
  const facts = readLogFacts(
    '2023-11-21T14:54:26.670+08:00  INFO 32742 --- [           main] com.example.demo.DemoApplication         : Started DemoApplication in 2.345 seconds (process running for 2.789)\n',
  )
  assert.equal(facts.started, true)
  assert.equal(facts.port, undefined)
})

check('从 Tomcat 启动行认出 port(s) 写法', () => {
  const facts = readLogFacts(
    '2023-11-21T14:54:26.661+08:00  INFO 32742 --- [           main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat started on port(s): 8080 (http) with context path \'\'\n',
  )
  assert.equal(facts.port, 8080)
})

check('★ Tomcat initialized 行不再当端口线索（早于监听，D7）', () => {
  const facts = readLogFacts(
    '2023-11-21T14:54:26.078+08:00  INFO 32742 --- [           main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat initialized with port(s): 8080 (http)\n',
  )
  assert.equal(facts.port, undefined, 'initialized 早于 socket 监听，认成端口会让实例提前标 running')
  assert.equal(facts.started, false)
})

check('兼容不带 (s) 的 Tomcat 启动行', () => {
  const facts = readLogFacts(
    '2023-11-21T14:54:26.661+08:00  INFO 32742 --- [           main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat started on port 8080 (http) with context path \'\'\n',
  )
  assert.equal(facts.port, 8080)
})

check('★ 随机端口：端口只来自 started 行（initialized 的 0 被忽略）', () => {
  const facts = readLogFacts(
    '2023-11-21T14:54:26.078+08:00  INFO 32742 --- [           main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat initialized with port(s): 0 (http)\n' +
      '2023-11-21T14:54:26.661+08:00  INFO 32742 --- [           main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat started on port(s): 53214 (http) with context path \'\'\n',
  )
  assert.equal(facts.port, 53214)
})

check('Node 监听行仍然认得出端口', () => {
  assert.equal(readLogFacts('Listening on http://localhost:5173\n').port, 5173)
  assert.equal(readLogFacts('Server running at http://127.0.0.1:3000\n').port, 3000)
})

check('★ JDWP 的 Listening for transport dt_socket 行不会被当成应用端口', () => {
  assert.equal(
    readLogFacts('Listening for transport dt_socket at address: 5005\n').port,
    undefined,
    'JDWP 端口不是应用端口，不能进 record.ports（会被端口注册表 TCP 复验触发 handshake failed）',
  )
  assert.equal(
    readLogFacts(
      'Listening for transport dt_socket at address: 5005\n' +
        'o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat started on port(s): 8080 (http)\n',
    ).port,
    8080,
    '跳过 JDWP 行后仍要认出真正的 Tomcat 端口',
  )
})

check('认出 Nacos 注册（两种真实写法）', () => {
  assert.equal(
    readLogFacts('nacos registry, DEFAULT_GROUP user-service 192.168.1.5:8081 register finished\n').registered,
    true,
  )
  assert.equal(
    readLogFacts('c.a.n.client.config.impl.ClientWorker : [REGISTER-SERVICE] public user-service registering\n')
      .registered,
    true,
  )
})

check('Nacos 的无关日志不算注册', () => {
  assert.equal(readLogFacts('nacos registry, DEFAULT_GROUP user-service subscribe\n').registered, false)
})

check('认出端口占用（带端口号的那条）', () => {
  const facts = readLogFacts('***************************\nAPPLICATION FAILED TO START\n***************************\n')
  assert.equal(facts.error, 'Spring Boot failed to start')
})

check('认出 Address already in use', () => {
  assert.equal(readLogFacts('java.net.BindException: Address already in use\n').error, 'port already in use')
})

check('认出 Node 的 EADDRINUSE', () => {
  assert.equal(readLogFacts("Error: listen EADDRINUSE: address already in use :::3000\n").error, 'port already in use')
})

check('认出 mvn 的 BUILD FAILURE', () => {
  assert.equal(readLogFacts('[INFO] BUILD FAILURE\n').error, 'build failed')
})

check('普通日志不产生任何事实', () => {
  const facts = readLogFacts('[INFO] Building order-service 1.0.0\n[INFO] Nothing to compile\n')
  assert.equal(facts.started, false)
  assert.equal(facts.registered, false)
  assert.equal(facts.port, undefined)
  assert.equal(facts.error, undefined)
})

check('mergeFacts：error 用先到的（后面全是噪音）', () => {
  const first = readLogFacts('[INFO] BUILD FAILURE\n')
  const later = readLogFacts('Address already in use\n')
  assert.equal(mergeFacts(first, later).error, 'build failed')
})

check('mergeFacts：后到的补齐前面缺的', () => {
  const first = readLogFacts('nothing here\n')
  const later = readLogFacts('Started App in 1.5 seconds\n')
  assert.equal(mergeFacts(first, later).started, true)
})

process.stdout.write('\n── 存储记录的二次校验（坏记录读出来是"缺失"）──\n')

/** 造一条合法记录。 */
function record(overrides = {}) {
  return {
    id: 'run_abc_1',
    label: 'user-service',
    kind: 'maven',
    module: 'user-service',
    argv: ['mvn', '-pl', 'user-service', 'spring-boot:run'],
    cwd: '',
    status: 'stopped',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    ...overrides,
  }
}

check('合法记录原样通过', () => {
  const revived = reviveRecord(record())
  assert.equal(revived?.id, 'run_abc_1')
  assert.equal(revived?.status, 'stopped')
})

check('★ 上次宿主被杀留下的 running 记录要降级成 stopped', () => {
  const revived = reviveRecord(record({ status: 'running', pid: 123 }))
  assert.equal(revived?.status, 'stopped')
  assert.match(revived?.failure ?? '', /host was shut down/)
})

check('starting / stopping 同样降级', () => {
  assert.equal(reviveRecord(record({ status: 'starting' }))?.status, 'stopped')
  assert.equal(reviveRecord(record({ status: 'stopping' }))?.status, 'stopped')
})

check('failed 不降级（它本来就是终态）', () => {
  assert.equal(reviveRecord(record({ status: 'failed' }))?.status, 'failed')
})

check('id 不匹配 [a-zA-Z0-9_-]+ 就丢掉', () => {
  assert.equal(reviveRecord(record({ id: 'run.with.dots' })), undefined)
  assert.equal(reviveRecord(record({ id: '' })), undefined)
})

check('非对象 / 缺关键字段就丢掉', () => {
  assert.equal(reviveRecord(null), undefined)
  assert.equal(reviveRecord('x'), undefined)
  assert.equal(reviveRecord(record({ label: 42 })), undefined)
  assert.equal(reviveRecord(record({ startedAt: 'yesterday' })), undefined)
  assert.equal(reviveRecord(record({ status: 'weird' })), undefined)
  assert.equal(reviveRecord(record({ argv: 'not-an-array' })), undefined)
})

check('MAX_HISTORY 是正数（面板不该无限长）', () => {
  assert.ok(MAX_HISTORY > 0 && MAX_HISTORY <= 100)
})

process.stdout.write('\n── 启动包装与 id ──\n')

check('wrapArgv（POSIX）把真实命令放在 exec "$@" 后面', () => {
  const wrapped = wrapArgv(['mvn', '-pl', 'user-service', 'spring-boot:run'], 'linux')
  assert.equal(wrapped[0], '/bin/sh')
  assert.equal(wrapped[1], '-c')
  assert.match(wrapped[2], /echo "DSH_DEVTOOLS_PID=\$\$"/)
  assert.match(wrapped[2], /exec "\$@"/)
  // 真实 argv 原样在末尾，没有被 shell 拼成一整条字符串
  assert.deepEqual(wrapped.slice(4), ['mvn', '-pl', 'user-service', 'spring-boot:run'])
})

check('wrapArgv（POSIX）保留带空格的参数（不经过 shell 拼接）', () => {
  const wrapped = wrapArgv(['node', '--title', 'my app'], 'linux')
  assert.deepEqual(wrapped.slice(4), ['node', '--title', 'my app'])
})

check('wrapArgv（Windows）用 cmd.exe 包 .cmd 命令', () => {
  const wrapped = wrapArgv(['mvn', '-v'], 'win32')
  assert.match(wrapped[0], /(cmd\.exe|ComSpec)/iu)
  assert.deepEqual(wrapped.slice(-2), ['mvn', '-v'])
})

check('wrapArgv（Windows）不包真正的 exe', () => {
  const argv = ['C:\\jdk\\bin\\java.exe', '-version']
  assert.deepEqual(wrapArgv(argv, 'win32'), argv)
})

// ── 票 01：最终 spawn 的 argv 是纯决策（POSIX raw 也带 pid 壳；票 09：Windows 走 node 小壳） ──

check('★★ spawnArgvOf（POSIX）：raw 的 java @argfile 也套 pid 探测壳，argv 原样交给 exec "$@"', () => {
  const raw = ['/jdk/bin/java', '@/tmp/spring args.txt', '-Dname=a b']
  const decided = spawnArgvOf({ argv: raw, raw: true }, 'linux')
  assert.equal(decided[0], '/bin/sh')
  assert.equal(decided[1], '-c')
  assert.match(decided[2], /echo "DSH_DEVTOOLS_PID=\$\$"/)
  assert.match(decided[2], /exec "\$@"/)
  // @argfile 与带空格的参数都在 argv 里原样传给真实命令，不经过 shell 解释
  assert.deepEqual(decided.slice(4), raw)
})

check('spawnArgvOf（POSIX）：普通启动与 raw 走同一条 pid 壳', () => {
  const argv = ['mvn', '-pl', 'user service', 'spring-boot:run']
  const normal = spawnArgvOf({ argv }, 'darwin')
  assert.deepEqual(normal, spawnArgvOf({ argv, raw: true }, 'darwin'))
  assert.deepEqual(normal.slice(4), argv)
})

check('★★ spawnArgvOf（Windows）：raw 也进 node pid 壳，真实命令原样传给壳', () => {
  const argv = ['C:\\jdk\\bin\\java.exe', '@C:\\tmp\\args file.txt', '-Dname=a b']
  const decided = spawnArgvOf({ argv, raw: true }, 'win32')
  assert.equal(decided[0], process.execPath)
  assert.equal(decided[1], '-e')
  assert.equal(decided[2], WINDOWS_PID_SHELL)
  // raw 的语义不变：真实命令不经过 cmd.exe，逐项交给壳去 spawn
  assert.deepEqual(decided.slice(3), argv)
})

check('spawnArgvOf（Windows）：普通启动先按 cmd.exe 包装，再进 pid 壳', () => {
  const argv = ['mvn', '-v']
  const decided = spawnArgvOf({ argv }, 'win32')
  assert.equal(decided[0], process.execPath)
  assert.equal(decided[1], '-e')
  assert.equal(decided[2], WINDOWS_PID_SHELL)
  const command = decided.slice(3)
  assert.match(command[0], /(cmd\.exe|ComSpec)/iu)
  assert.deepEqual(command.slice(-2), argv)
})

check('★ Windows pid 壳脚本：打印子进程 pid、转发 stdio、退出码原样返回', () => {
  assert.match(WINDOWS_PID_SHELL, /DSH_DEVTOOLS_PID=/u)
  assert.match(WINDOWS_PID_SHELL, /child\.pid/u)
  assert.match(WINDOWS_PID_SHELL, /stdio: 'inherit'/u)
  assert.match(WINDOWS_PID_SHELL, /process\.exit\(/u)
})

await checkAsync('★★ Windows pid 壳真实执行：pid 行在最前、stdout/stderr 转发、退出码一致', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      WINDOWS_PID_SHELL,
      process.execPath,
      '-e',
      'process.stdout.write("HELLO\\n"); process.stderr.write("ERR\\n"); process.exit(7)',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const stdout = []
  const stderr = []
  child.stdout.on('data', (chunk) => stdout.push(chunk))
  child.stderr.on('data', (chunk) => stderr.push(chunk))
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (exitCode) => resolve(exitCode))
  })
  const out = Buffer.concat(stdout).toString('utf8')
  const err = Buffer.concat(stderr).toString('utf8')
  assert.match(out, /^DSH_DEVTOOLS_PID=\d+\r?\n/u)
  assert.match(out, /HELLO/u)
  assert.match(err, /ERR/u)
  assert.equal(code, 7)
})

await checkAsync('★★ 启动接线：raw run 在 POSIX 上 spawn pid 壳；Windows 上 spawn node 小壳', async () => {
  const registry = new RunRegistry()
  const spawns = []
  const ctx = {
    subprocess: {
      spawn(options) {
        spawns.push([...options.argv])
        return {
          done: new Promise(() => undefined),
          terminate() {},
          async waitForExit() {
            return true
          },
          collected: {
            stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          },
        }
      },
    },
  }
  const rawArgv = ['java', '@/tmp/args file.txt', '-Dname=a b']
  const result = registry.start(
    ctx,
    { label: 'raw java', kind: 'custom', module: '', argv: rawArgv, cwd: '/tmp', raw: true },
    { logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000, maxConcurrentRuns: 0, middlewareReadyMs: 1000 },
  )
  assert.equal(result.ok, true, result.reason)
  assert.equal(spawns.length, 1)
  if (process.platform === 'win32') {
    assert.equal(spawns[0][0], process.execPath, 'Windows 上 raw 必须经过 node pid 壳')
    assert.equal(spawns[0][1], '-e')
    assert.equal(spawns[0][2], WINDOWS_PID_SHELL)
    assert.deepEqual(spawns[0].slice(3), rawArgv)
  } else {
    assert.equal(spawns[0][0], '/bin/sh', 'POSIX 上 raw 必须经过 pid 探测壳')
    assert.deepEqual(spawns[0].slice(4), rawArgv)
  }
  await registry.stopAll(ctx)
})

check('★ pid 探测行解析成 record.pid，并从用户日志里摘掉', () => {
  const instance = encodingInstance()
  instance.handle = fakeLogHandle('DSH_DEVTOOLS_PID=4242\n[INFO] 启动成功\n')
  instance.drainLog()
  assert.equal(instance.record.pid, 4242)
  const text = instance.readLogs(0).text
  assert.ok(!text.includes('DSH_DEVTOOLS_PID='), `pid 行没摘掉：${text}`)
  assert.match(text, /\[INFO\] 启动成功/u)
})

check('★ pid 解析失败不影响启动：没有 / 坏的探测行照常处理后续日志', () => {
  const missing = encodingInstance()
  missing.handle = fakeLogHandle('[INFO] 第一行正常输出\n')
  assert.doesNotThrow(() => missing.drainLog())
  assert.equal(missing.record.pid, undefined)
  assert.match(missing.readLogs(0).text, /第一行正常输出/u)

  const malformed = encodingInstance()
  malformed.handle = fakeLogHandle('DSH_DEVTOOLS_PID=abc\n[INFO] 照常输出\n')
  assert.doesNotThrow(() => malformed.drainLog())
  assert.equal(malformed.record.pid, undefined)
  assert.match(malformed.readLogs(0).text, /照常输出/u)
})

// ── 启动前体积预检（ADR-0007：classpath 走 @argfile，剩下的超限要给人话） ──

check('launchSizeBudget：Windows 3 万、POSIX 90 万', () => {
  assert.equal(launchSizeBudget('win32'), 30_000)
  assert.ok(launchSizeBudget('linux') > 500_000)
  assert.ok(launchSizeBudget('darwin') > 500_000)
})

check('checkLaunchSize：短命令 + 正常环境通过', () => {
  assert.deepEqual(checkLaunchSize(['C:\\jdk\\bin\\java.exe', '@C:\\tmp\\args'], { PATH: '/usr/bin' }, 'win32'), {
    ok: true,
  })
})

check('checkLaunchSize：Windows 上 400 条 classpath 拼在 argv 里会拒绝，并指向 @argfile', () => {
  // 模拟"普通运行没走 argfile"的旧行为：一条 -cp 参数就几万字符
  const longClasspath = Array.from(
    { length: 400 },
    (_, index) =>
      `C:\\Users\\u\\.m2\\repository\\org\\example\\some-artifact-${String(index)}\\1.2.3\\some-artifact-${String(index)}-1.2.3.jar`,
  ).join(';')
  const result = checkLaunchSize(['java', '-cp', longClasspath, 'com.shop.A'], undefined, 'win32')
  assert.equal(result.ok, false)
  assert.match(result.reason, /too long/u)
  assert.match(result.reason, /@argfile/u)
})

check('checkLaunchSize：环境块超限也给可读原因', () => {
  const env = { BIG: 'x'.repeat(40_000) }
  const result = checkLaunchSize(['java', '-version'], env, 'win32')
  assert.equal(result.ok, false)
  assert.match(result.reason, /environment block is too long/u)
})

// ── 非零退出的失败原因（票 01：最后一段输出 + 实际命令行） ──

/** 造一个不真启动进程的实例（只测退出时的失败文本）。 */
function exitOnlyInstance(argv) {
  return new RunInstance('run_exit_1', {
    label: 'x',
    kind: 'maven',
    module: 'x',
    argv,
    cwd: '/tmp',
    logMaxBytes: 1024,
    logSpillBytes: 0,
    graceMs: 1000,
  })
}

check('★ 非零退出（含 -1）：failure 带最后一段输出与实际命令行', () => {
  const instance = exitOnlyInstance(['C:\\jdk\\bin\\java.exe', '@/tmp/dev.args'])
  instance.ring = 'Exception in thread "main" java.lang.NoClassDefFoundError: com/shop/A\n'
  instance.totalChars = instance.ring.length
  instance.onExit(-1, null)
  const failure = instance.record.failure ?? ''
  assert.match(failure, /process exit code -1/u)
  assert.ok(failure.includes('command: C:\\jdk\\bin\\java.exe @/tmp/dev.args'), `要带命令行：${failure}`)
  assert.ok(failure.includes('NoClassDefFoundError'), `要带最后一段输出：${failure}`)
})

check('认出来的错误保留在第一行，后面跟命令行与输出', () => {
  const instance = exitOnlyInstance(['java', '-jar', 'app.jar'])
  instance.facts = { started: false, registered: false, error: 'port already in use' }
  instance.ring = 'Web server failed to start. Port 8080 was already in use.\n'
  instance.totalChars = instance.ring.length
  instance.onExit(1, null)
  const failure = instance.record.failure ?? ''
  assert.match(failure, /^port already in use \(command: java -jar app\.jar\)/u)
  assert.match(failure, /Port 8080 was already in use/u)
})

check('超长命令行（JDK 8 没走 @argfile）截中间、留两头', () => {
  const longClasspath = Array.from({ length: 400 }, (_, index) => `C:\\m2\\dep-${String(index)}.jar`).join(';')
  const instance = exitOnlyInstance(['C:\\jdk8\\bin\\java.exe', '-cp', longClasspath, 'com.shop.Main'])
  instance.ring = 'boom\n'
  instance.totalChars = instance.ring.length
  instance.onExit(1, null)
  const failure = instance.record.failure ?? ''
  assert.ok(failure.length < 3_000, `失败原因不能把整个 classpath 塞进去（实际 ${String(failure.length)} 字符）`)
  assert.ok(failure.includes('C:\\jdk8\\bin\\java.exe -cp'), '开头要留下可执行文件与 -cp')
  assert.ok(failure.includes('com.shop.Main'), '结尾要留下主类')
  assert.ok(failure.includes('…'), '截断处要能看出来被截了')
})

check('退出码 0 → 不写 failure', () => {
  const instance = exitOnlyInstance(['true'])
  instance.onExit(0, null)
  assert.equal(instance.record.failure, undefined)
  assert.equal(instance.record.status, 'stopped')
})

/*
 * ★★ 真机事故回归：调试启动的 JVM 停在断点上，用户点「跳过」后应用自己跑完，
 *    控制台只剩 transport error 202 / VM_DEAD(112)。
 *
 * 根因是"落定"被当成了"结束"：调试会话的收尸用的是 `onSettle`，而
 * `isSettled('running') === true` —— 应用打出**第一行日志**、状态从 starting
 * 变 running 的那一瞬间就触发了收尸，JDI 桥被杀，JDWP 随即放跑 suspend=y
 * 的目标 VM。所以这里必须把两个语义钉死：running 算落定、但不算结束。
 */
check('★ onStopped：应用刚起来（第一行日志 → running）不算结束，进程退出才算', () => {
  const instance = exitOnlyInstance(['java', 'demo.java'])
  let stopped = 0
  instance.onStopped(() => {
    stopped += 1
  })
  // 第一行日志 → 就绪（真实链路是 drainLog → checkReady('log')）
  instance.facts = { started: true, registered: false, error: undefined }
  instance.checkReady('log')
  assert.equal(instance.record.status, 'running')
  assert.equal(instance.settled, true, 'running 让出启动槽位（isSettled 的语义）')
  instance.touch()
  assert.equal(stopped, 0, 'running 不是结束：调试会话/JDI 桥不能被收掉（真机事故）')
  instance.onExit(0, null)
  assert.equal(stopped, 1, '进程退出才算结束')
})

check('makeRunId 满足 storageDomain 的 key 约束', () => {
  for (let i = 0; i < 50; i += 1) {
    const id = makeRunId(Date.now())
    assert.match(id, /^[a-zA-Z0-9_-]+$/, `不合格的 id: ${id}`)
  }
})

check('makeRunId 不重复', () => {
  const ids = new Set()
  for (let i = 0; i < 200; i += 1) ids.add(makeRunId(1700000000000))
  assert.equal(ids.size, 200)
})

process.stdout.write('\n── ★ 日志按游标读（修过的 bug：两个页签互相吞噬）──\n')

/** 造一个不真启动进程的实例，只用来测日志缓冲。 */
function logOnlyInstance() {
  return new RunInstance('run_test_1', {
    label: 'x', kind: 'maven', module: 'x', argv: ['true'], cwd: '/tmp',
    logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000,
  })
}

check('两个订阅者各自都能读到完整日志', () => {
  const instance = logOnlyInstance()
  // 直接喂环形缓冲（绕开真进程）
  instance.ring = 'AAA\nBBB\nCCC\n'
  instance.totalChars = instance.ring.length
  const a = instance.readLogs(0)
  const b = instance.readLogs(0)
  assert.equal(a.text, 'AAA\nBBB\nCCC\n')
  assert.equal(b.text, 'AAA\nBBB\nCCC\n', '第二个订阅者必须也能拿到全量')
  assert.equal(a.cursor, b.cursor)
})

check('同一个订阅者第二次读只拿到增量', () => {
  const instance = logOnlyInstance()
  instance.ring = 'AAA\n'
  instance.totalChars = 4
  const first = instance.readLogs(0)
  instance.ring += 'BBB\n'
  instance.totalChars = 8
  const second = instance.readLogs(first.cursor)
  assert.equal(second.text, 'BBB\n')
  assert.equal(second.lossy, false)
})

check('没有新内容时读出空串', () => {
  const instance = logOnlyInstance()
  instance.ring = 'AAA\n'
  instance.totalChars = 4
  const first = instance.readLogs(0)
  const again = instance.readLogs(first.cursor)
  assert.equal(again.text, '')
  assert.equal(again.lossy, false)
})

check('★ 游标滚出窗口 → lossy 且返回整个窗口（客户端要替换）', () => {
  const instance = logOnlyInstance()
  instance.ring = 'CCC\n'
  instance.totalChars = 100 // 前面 96 个字符已经被挤掉了
  const read = instance.readLogs(0)
  assert.equal(read.lossy, true)
  assert.equal(read.text, 'CCC\n', 'lossy 时给的是整个保留窗口，不是增量')
  assert.equal(read.cursor, 100)
})

check('游标刚好在窗口起点上不算 lossy', () => {
  const instance = logOnlyInstance()
  instance.ring = 'CCC\n'
  instance.totalChars = 100
  assert.equal(instance.readLogs(96).lossy, false)
})

process.stdout.write('\n── 客户端：lossy 要替换而不是追加 ──\n')

check('lossy=false 是追加', () => {
  const chunk = { id: 'r', cursor: 3, text: 'BBB', lossy: false }
  assert.equal(appendChunk('AAA', chunk), 'AAABBB')
})

check('★ lossy=true 是替换（追加会出现大段重复）', () => {
  const chunk = { id: 'r', cursor: 100, text: 'CCC\n', lossy: true }
  assert.equal(appendChunk('AAA\nBBB\n', chunk), 'CCC\n')
})

check('超过上限时保留尾部', () => {
  const chunk = { id: 'r', cursor: 1, text: 'x'.repeat(200_000), lossy: false }
  const result = appendChunk('', chunk)
  assert.equal(result.length, 120_000)
})

process.stdout.write('\n── 客户端：扫描子目录与 cwd 拼接 ──\n')

check('两者都空 → 空串', () => {
  assert.equal(joinSubpath('', ''), '')
})

check('只有子目录', () => {
  assert.equal(joinSubpath('.fixtures/boot-shop', ''), '.fixtures/boot-shop')
})

check('只有候选自己的目录', () => {
  assert.equal(joinSubpath('', 'frontend'), 'frontend')
})

check('两级拼接', () => {
  assert.equal(joinSubpath('.fixtures/boot-shop', 'user-service'), '.fixtures/boot-shop/user-service')
})

check("候选给 '.' 时不拼出 /./", () => {
  assert.equal(joinSubpath('.fixtures/boot-shop', '.'), '.fixtures/boot-shop')
})

check('前后多余的斜杠会被去掉', () => {
  assert.equal(joinSubpath('/a/b/', '/c/'), 'a/b/c')
})

process.stdout.write('\n── 客户端：端口不一致的判定 ──\n')

check('没有预计值 → 不算不一致', () => {
  assert.equal(portMismatch(record({ ports: [{ port: 8081, url: '', source: 'probe' }] })), undefined)
})

check('还没确认到端口 → 不算不一致', () => {
  assert.equal(portMismatch(record({ expectedPort: 8081 })), undefined)
})

check('一致 → undefined', () => {
  const r = record({ expectedPort: 8081, ports: [{ port: 8081, url: '', source: 'probe' }] })
  assert.equal(portMismatch(r), undefined)
})

check('★ 不一致 → 报出两边', () => {
  const r = record({ expectedPort: 8082, ports: [{ port: 8083, url: '', source: 'probe' }] })
  assert.deepEqual(portMismatch(r), { expected: 8082, actual: [8083] })
})

check('监听多个端口时"包含"即一致', () => {
  const r = record({
    expectedPort: 8081,
    ports: [
      { port: 8081, url: '', source: 'probe' },
      { port: 9090, url: '', source: 'probe' },
    ],
  })
  assert.equal(portMismatch(r), undefined)
})

process.stdout.write('\n── 客户端：杂项 ──\n')

check('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1023), '1023 B')
  assert.equal(formatBytes(3200), '3.1 KB')
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB')
})

check('每个状态都有中文', () => {
  for (const status of ['starting', 'running', 'stopping', 'stopped', 'failed']) {
    assert.equal(typeof STATUS_TEXT[status], 'string')
    assert.ok(STATUS_TEXT[status].length > 0)
  }
})

process.stdout.write('\n── ★ 存储 schema 不能丢字段（阶段 8 踩到的坑）──\n')

/**
 * 一条**把所有字段都填满**的 run 记录。
 *
 * ⚠️ 这份样本必须覆盖 `RunRecord` 的**每一个**字段。漏掉哪个，
 * 对应的字段就失去了保护 —— 而 zod 的 object 会**静默剥掉**没声明的 key，
 * 症状是"磁盘上明明写着、读回来却没了"，极难查。
 */
const FULL_RECORD = {
  id: 'run_test_1',
  label: '1: pnpm test',
  kind: 'custom',
  // 票 05：启动模式是新的必需字段（旧记录读回时由 reviveRecord 推断）。
  mode: 'debug',
  module: '',
  entryPoint: 'dev',
  argv: ['/bin/zsh', '-lc', 'pnpm test'],
  command: 'pnpm test',
  terminal: true,
  cwd: '/tmp/ws',
  status: 'queued',
  pid: 1234,
  expectedPort: 3000,
  portHint: { kind: 'literal', port: 3000, raw: '3000' },
  ports: [{ port: 3000, url: 'http://127.0.0.1:3000', source: 'probe' }],
  startedAt: 1,
  readyAt: 2,
  readyVia: 'port',
  endedAt: 3,
  exitCode: 0,
  signal: null,
  failure: 'x',
  queuePosition: 2,
  waitingFor: ['redis'],
  note: '等 redis 超时，先起了',
  logBytes: 10,
  logLossy: false,
  logSpillPath: '/tmp/x.log',
}

/**
 * 一条完整的 `DevState`（票 05 迁移用例要过 `runSchema` 的 devSchema）。
 *
 * ⚠️ 字段必须和 `contract.ts` 的 `DevState` 对齐：schema 是过滤式的，少一个就
 * 会在读回时被静默剥掉。
 */
const DEV_STATE = {
  runId: 'run_test_1',
  label: 'demo',
  bootModule: 'order-service',
  mainClass: 'com.shop.A',
  phase: 'watching',
  strategy: 'jdi',
  debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
  watchedModules: ['order-service'],
  warnings: [],
}

check('★ schema 覆盖 RunRecord 的每一个字段（少一个就会被静默丢掉）', () => {
  const parsed = runSchema.parse(FULL_RECORD)
  const dropped = Object.keys(FULL_RECORD).filter((key) => !(key in parsed))
  assert.deepEqual(dropped, [], `这些字段会被静默丢掉：${dropped.join(', ')}`)
  // 反向也查一遍：解析结果不该凭空多出字段
  const extra = Object.keys(parsed).filter((key) => !(key in FULL_RECORD))
  assert.deepEqual(extra, [], `样本里没有但 schema 里有：${extra.join(', ')}`)
})

check('★ queued 是合法状态（阶段 5 漏了它，排队记录重载即被判非法）', () => {
  assert.equal(runSchema.parse({ ...FULL_RECORD, status: 'queued' }).status, 'queued')
})

check('portHint 四种形态都能过', () => {
  for (const hint of [
    { kind: 'literal', port: 8080, raw: '8080' },
    { kind: 'placeholder', envVar: 'PORT', raw: '${PORT}' },
    { kind: 'random', raw: '0' },
    { kind: 'unknown', raw: '?' },
  ]) {
    assert.equal(runSchema.parse({ ...FULL_RECORD, portHint: hint }).portHint.kind, hint.kind)
  }
})

// ───────────────────── 票 05：路由 / 槽位键 / 旧记录模式推断 ─────────────────────

process.stdout.write('\n── 票 05 + 二轮票 02：路由 / 槽位键 / 旧记录模式推断 ──\n')

/** 造一条可以参与路由的完整 run 记录（测试专用）。 */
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
 * spec §C 的路由期望表（测试侧独立实现，故意不 import 被测函数）。
 * @param input - `{ terminal, origin, mode, serviceMember }`。
 * @returns 窗口 id 或 undefined。
 */
function expectedWindow(input) {
  if (input.terminal === true) return undefined
  if (input.serviceMember === true) return 'services'
  if (input.origin?.source === 'maven') return 'build'
  if (input.mode === 'debug') return 'debug'
  return 'run'
}

check('★ 路由表全组合：来源 × 模式 × 服务成员 × terminal × 有无 configId（kind 不参与）', () => {
  /** 全部来源；`undefined` = 旧记录没有 origin（按 unknown 处理，不认作构建）。 */
  const ORIGINS = [
    undefined,
    { source: 'gutter' },
    { source: 'run-config' },
    { source: 'services' },
    { source: 'ai' },
    { source: 'unknown' },
    { source: 'maven' },
  ]
  // 票 05：模式收敛为 run / debug（热更新靠 `dev` 状态表达，不再是模式）。
  const MODES = ['run', 'debug']
  assert.deepEqual([...ROUTED_WINDOW_IDS].sort(), ['build', 'debug', 'run', 'services'])
  let combos = 0
  for (const terminal of [false, true]) {
    for (const origin of ORIGINS) {
      for (const mode of MODES) {
        for (const serviceMember of [false, true]) {
          for (const configId of [undefined, 'cfg_route']) {
            const input = {
              terminal,
              mode,
              serviceMember,
              ...(origin === undefined ? {} : { origin }),
              ...(configId === undefined ? {} : { configId }),
            }
            assert.equal(
              routeRunWindow(input),
              expectedWindow(input),
              `terminal=${String(terminal)} origin=${origin?.source ?? 'undefined'} mode=${mode} member=${String(serviceMember)} configId=${String(configId)}`,
            )
            combos += 1
          }
        }
      }
    }
  }
  assert.equal(combos, 112, '矩阵必须覆盖全部组合（2 terminal × 7 来源 × 2 模式 × 2 成员 × 2 configId）')
})

check('★ kind 不参与归属：Java 启动即使 kind=maven 也进运行窗', () => {
  // ★ 二轮票 02 的核心回归（spec §C / ADR-0011）：lang-java 对 spring-boot /
  //   java-application / maven-goal 记录 recordKind='maven'，dev 请求也硬编码
  //   kind:'maven' —— 判窗口绝不能看它。
  const springBoot = routable({
    id: 'run_spring_boot',
    kind: 'maven',
    mode: 'run',
    origin: { source: 'gutter' },
    module: 'yudao-server',
    entryPoint: 'cn.iocoder.YudaoServerApplication',
  })
  assert.equal(routeOfRun(springBoot, undefined), 'run', 'gutter 启动的 Spring Boot 必须进运行窗')
  assert.equal(routeOfRun(springBoot, { id: 'cfg_app' }), 'run')
  assert.equal(
    routeOfRun(routable({ ...springBoot, mode: 'debug' }), undefined),
    'debug',
    '同一条记录的调试启动进调试窗（旧规则下永远不可达）',
  )
  // Maven 工具窗 / `maven.execute`：origin 显式 maven，与 kind 无关。
  assert.equal(
    routeOfRun(routable({ kind: 'maven', mode: 'run', origin: { source: 'maven' }, module: 'order' }), undefined),
    'build',
  )
  assert.equal(routeRunWindow({ mode: 'run', origin: { source: 'maven' }, kind: 'java-application' }), 'build')
})

check('★ terminal 永不进底部工具窗（即使它是服务成员 / Maven 来源 / debug）', () => {
  for (const origin of [undefined, { source: 'maven' }, { source: 'gutter' }]) {
    for (const mode of ['run', 'debug']) {
      for (const serviceMember of [false, true]) {
        assert.equal(
          routeRunWindow({
            terminal: true,
            mode,
            serviceMember,
            configId: 'cfg_x',
            ...(origin === undefined ? {} : { origin }),
          }),
          undefined,
          `terminal origin=${origin?.source ?? 'undefined'} mode=${mode} member=${String(serviceMember)}`,
        )
      }
    }
  }
})

check('★ 服务成员优先于来源 / 模式：调试与 Maven 实例也归服务窗', () => {
  assert.equal(routeRunWindow({ mode: 'run', origin: { source: 'maven' }, serviceMember: true }), 'services')
  assert.equal(routeRunWindow({ mode: 'debug', origin: { source: 'gutter' }, serviceMember: true }), 'services')
  assert.equal(routeRunWindow({ mode: 'debug', origin: { source: 'maven' }, serviceMember: false }), 'build', 'Maven 来源在模式之前')
})

check('routeOfRun：配置缺省（Maven / AI）按非成员处理；配置成员感跟着配置走', () => {
  assert.equal(routeOfRun(routable({ mode: 'debug', origin: { source: 'gutter' } }), undefined), 'debug')
  assert.equal(routeOfRun(routable({ mode: 'run', origin: { source: 'gutter' }, configId: 'cfg_1' }), undefined), 'run')
  assert.equal(routeOfRun(routable({ mode: 'run', origin: { source: 'gutter' }, configId: 'cfg_1' }), { id: 'cfg_1' }), 'run')
  assert.equal(
    routeOfRun(routable({ mode: 'run', origin: { source: 'gutter' }, configId: 'cfg_1' }), { id: 'cfg_1', serviceMember: true }),
    'services',
  )
})

check('★ 旧记录模式迁移：只剩 run / debug；旧 dev 读成 run（dev 状态另行表达）', () => {
  assert.equal(isRunMode('debug'), true)
  assert.equal(isRunMode('run'), true)
  assert.equal(isRunMode('dev'), false, '票 05：dev 不再是落盘模式')
  assert.equal(isRunMode('live'), false)
  assert.equal(isRunMode(undefined), false)
  assert.equal(inferRunMode({}), 'run')
  assert.equal(inferRunMode({ mode: 'debug' }), 'debug')
  assert.equal(inferRunMode({ mode: 'run', dev: {} }), 'run', 'dev 状态不改变模式')
  assert.equal(inferRunMode({ dev: {} }), 'run', '只有 dev 状态（旧热更新启动）→ run + dev')
  assert.equal(inferRunMode({ mode: 'dev', dev: {} }), 'run', '旧 mode:"dev" 迁移成 run')
  assert.equal(inferRunMode({ mode: 'bogus', dev: {} }), 'run', '非法值按 run 兜底')
})

check('★ 落盘 schema：mode 可选（旧记录不判非法）；旧 dev 仍能读入并由 reviveRecord 迁移', () => {
  const { mode: _drop, ...legacy } = { ...FULL_RECORD, status: 'stopped' }
  assert.equal(runSchema.parse(legacy).mode, undefined, 'schema 不该给旧记录补默认值（与显式值区分）')
  assert.equal(reviveRecord(legacy).mode, 'run', '旧记录没有 dev 状态 → 普通启动')
  // ★ 迁移用例（票 05 验收）：旧记录 mode:'dev' 读入后是 run + 保留 dev 状态。
  const oldDev = { ...FULL_RECORD, mode: 'dev', status: 'stopped', dev: DEV_STATE }
  assert.equal(runSchema.parse(oldDev).mode, 'dev', 'schema 必须接受旧 dev（否则整条记录被 backup-and-skip 丢掉）')
  const migrated = reviveRecord(runSchema.parse(oldDev))
  assert.equal(migrated.mode, 'run', '旧 mode:"dev" → run')
  assert.deepEqual(migrated.dev, DEV_STATE, '迁移不得丢 dev 状态（热更新历史 / 重跑依据）')
  assert.equal(reviveRecord({ ...legacy, dev: DEV_STATE }).mode, 'run', '旧记录有 dev 状态 → run + dev')
  assert.equal(reviveRecord({ ...legacy, mode: 'debug' }).mode, 'debug', '显式 debug 原样保留')
})

check('RunInstance：显式 mode 原样；缺省 run（dev 状态不参与推断）；setMode 后置修正', () => {
  const base = { label: 'x', kind: 'custom', module: '', argv: ['true'], cwd: '/w', logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000 }
  assert.equal(new RunInstance('run_m1', base).record.mode, 'run')
  assert.equal(new RunInstance('run_m2', { ...base, dev: {} }).record.mode, 'run', '只有 dev 状态 → 普通 run + 热更新能力')
  const debug = new RunInstance('run_m3', { ...base, dev: {}, mode: 'debug' })
  assert.equal(debug.record.mode, 'debug', '调试启动也带 dev 状态，必须靠显式 mode 区分')
  assert.equal(debug.setMode('debug'), false, '同值不重复写（不白白推一帧）')
})

await checkAsync('★ JDWP 端口不进应用端口：patchDev 剔除已收集端口；detach 后端口轮询仍过滤；SocketAttach 端口 5005 不暴露', async () => {
  const base = { label: 'x', kind: 'maven', module: '', argv: ['java', 'App'], cwd: '/w', logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000 }
  const dev = {
    runId: 'run_dbg_port',
    label: 'x',
    bootModule: '',
    mainClass: 'com.example.App',
    phase: 'starting',
    strategy: 'jdi',
    debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    watchedModules: [],
    warnings: [],
  }
  const instance = new RunInstance('run_dbg_port', { ...base, dev })
  instance.record = {
    ...instance.record,
    status: 'running',
    pid: 4242,
    ports: [
      { port: 8080, url: 'http://127.0.0.1:8080', source: 'probe' },
      { port: 5005, url: 'http://127.0.0.1:5005', source: 'probe' },
    ],
  }
  instance.patchDev(dev)
  assert.deepEqual(instance.record.ports.map((port) => port.port), [8080], 'JDWP 5005 必须从 record.ports 剔除')

  // detach 只清 dev 快照；JDWP 监听仍可能活着，端口轮询必须继续屏蔽 5005。
  instance.clearDev()
  const lsof = 'p4242\ncjava\nn*:8080\nn*:5005\n'
  const ctx = {
    subprocess: {
      spawn() {
        return {
          done: Promise.resolve({ exitCode: 0 }),
          terminate() {},
          collected: {
            stdout: { readFrom: () => ({ text: lsof, nextOffset: lsof.length, lossy: false }) },
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          },
        }
      },
    },
  }
  await instance.pollPorts(ctx)
  assert.deepEqual(instance.record.ports.map((port) => port.port), [8080], 'detach 后 lsof 再次看到 5005 也不能加入')
})

check('槽位键：有 configId 用 config:<id>，否则 kind:module:entryPoint', () => {
  assert.equal(slotKeyOf({ kind: 'custom', module: 'm', configId: 'cfg_1' }), 'config:cfg_1')
  assert.equal(slotKeyOf({ kind: 'custom', module: 'm', configId: '' }), 'custom:m:', '空 configId 当没有')
  assert.equal(slotKeyOf({ kind: 'maven', module: 'order-service', entryPoint: 'package' }), 'maven:order-service:package')
  assert.equal(slotKeyOf({ kind: 'maven', module: '' }), 'maven::', 'entryPoint 缺省也要稳定')
  assert.equal(configIdOfSlot('config:cfg_1'), 'cfg_1')
  assert.equal(configIdOfSlot('maven:order:package'), undefined)
})

check('★ 成员切换后立即重路由：同一条实例在运行 / 调试窗 ↔ 服务窗之间搬', () => {
  const run = routable({ id: 'run_cfg_1', kind: 'custom', mode: 'run', origin: { source: 'gutter' }, configId: 'cfg_1' })
  const debugRun = routable({ id: 'run_cfg_dbg', kind: 'maven', mode: 'debug', origin: { source: 'gutter' }, configId: 'cfg_1' })
  const plain = [{ id: 'cfg_1', serviceMember: false }]
  const member = [{ id: 'cfg_1', serviceMember: true }]
  assert.deepEqual(windowRunsOf([run], plain, 'run').map((item) => item.id), ['run_cfg_1'])
  assert.deepEqual(windowRunsOf([debugRun], plain, 'debug').map((item) => item.id), ['run_cfg_dbg'])
  assert.deepEqual(windowRunsOf([run, debugRun], plain, 'services').map((item) => item.id), [])
  assert.deepEqual(windowRunsOf([run], member, 'run').map((item) => item.id), [], '加进服务后不再出现在运行窗')
  assert.deepEqual(windowRunsOf([debugRun], member, 'debug').map((item) => item.id), [], '调试窗也一样')
  assert.deepEqual(windowRunsOf([run, debugRun], member, 'services').map((item) => item.id), ['run_cfg_1', 'run_cfg_dbg'])
})

check('★ 非成员 / 终端命令 / 没有配置的实例一律不进服务窗', () => {
  const memberRun = routable({ id: 'run_member', configId: 'cfg_member' })
  const plainRun = routable({ id: 'run_plain', configId: 'cfg_plain' })
  const mavenRun = routable({ id: 'run_maven', kind: 'maven', module: 'order', origin: { source: 'maven' } })
  const terminalRun = routable({ id: 'run_term', kind: 'custom', terminal: true, configId: 'cfg_member' })
  const configs = [
    { id: 'cfg_member', serviceMember: true },
    { id: 'cfg_plain', serviceMember: false },
  ]
  assert.deepEqual(
    serviceMemberRuns([memberRun, plainRun, mavenRun, terminalRun], configs).map((run) => run.id),
    ['run_member'],
  )
  assert.deepEqual(windowRunsOf([terminalRun], configs, 'services').map((run) => run.id), [])
})

check('★ 槽位分组：同一配置的两次启动只占一个槽位，最新在前；构建窗只收 Maven 来源', () => {
  const older = routable({ id: 'run_old', configId: 'cfg_1', startedAt: 1 })
  const newer = routable({ id: 'run_new', configId: 'cfg_1', startedAt: 5 })
  // Java 应用（kind=maven、来源 gutter）属于运行窗 —— 不能因为 kind 混进构建窗。
  const app = routable({
    id: 'run_app',
    kind: 'maven',
    module: 'yudao-server',
    origin: { source: 'gutter' },
    startedAt: 2,
  })
  // Maven 工具窗执行（来源 maven）才是构建窗的实例。
  const goal = routable({ id: 'run_mvn', kind: 'maven', module: 'order', origin: { source: 'maven' }, startedAt: 3 })
  const groups = slotGroupsOf([older, newer, app, goal], [{ id: 'cfg_1' }], 'run')
  assert.equal(groups.length, 2, 'app 属于运行窗；Maven 执行属于构建窗')
  assert.equal(groups[0].slotKey, 'config:cfg_1')
  assert.deepEqual(groups[0].runs.map((run) => run.id), ['run_new', 'run_old'])
  assert.equal(groups[0].latest.id, 'run_new')
  assert.deepEqual(
    slotGroupsOf([older, newer, app, goal], [{ id: 'cfg_1' }], 'build').map((group) => group.latest.id),
    ['run_mvn'],
    '构建窗只收 origin.source=maven 的实例',
  )
  assert.equal(slotGroupsOf([newer], [{ id: 'cfg_1' }], 'debug').length, 0, '调试窗只收调试实例')
})

check('★ 列表不交叉：每条实例恰好出现在一个窗口的列表里', () => {
  const configs = [
    { id: 'cfg_plain', serviceMember: false },
    { id: 'cfg_member', serviceMember: true },
  ]
  const runs = [
    routable({ id: 'run_gutter_app', kind: 'maven', mode: 'run', origin: { source: 'gutter' }, configId: 'cfg_plain', startedAt: 1 }),
    routable({ id: 'run_gutter_dbg', kind: 'maven', mode: 'debug', origin: { source: 'gutter' }, startedAt: 2 }),
    routable({ id: 'run_mvn_goal', kind: 'maven', mode: 'run', origin: { source: 'maven' }, module: 'order', startedAt: 3 }),
    routable({ id: 'run_member', kind: 'maven', mode: 'debug', origin: { source: 'maven' }, configId: 'cfg_member', startedAt: 4 }),
    routable({ id: 'run_term', terminal: true, kind: 'maven', mode: 'run', origin: { source: 'maven' }, startedAt: 5 }),
    routable({ id: 'run_ai', kind: 'custom', mode: 'run', origin: { source: 'ai' }, startedAt: 6 }),
  ]
  const seen = new Map()
  for (const windowId of ROUTED_WINDOW_IDS) {
    for (const run of windowRunsOf(runs, configs, windowId)) {
      assert.equal(seen.has(run.id), false, `${run.id} 同时出现在 ${String(seen.get(run.id))} 与 ${windowId}`)
      seen.set(run.id, windowId)
    }
  }
  assert.equal(seen.size, runs.length - 1, '除终端命令外每条实例恰好一次')
  assert.equal(seen.has('run_term'), false)
  assert.equal(seen.get('run_gutter_app'), 'run', 'gutter 启动的 Spring Boot 必须在运行窗')
  assert.equal(seen.get('run_gutter_dbg'), 'debug')
  assert.equal(seen.get('run_mvn_goal'), 'build', '只有 Maven 来源进构建窗')
  assert.equal(seen.get('run_member'), 'services', '服务成员优先于来源 / 模式')
  assert.equal(seen.get('run_ai'), 'run')
})

process.stdout.write('\n── 阶段 8：命令行怎么显示 ──\n')

check('formatCommand 直接拼普通参数', () => {
  assert.equal(formatCommand(['pnpm', 'run', 'dev']), 'pnpm run dev')
  assert.equal(formatCommand(['node', 'scripts/dev-link.mjs']), 'node scripts/dev-link.mjs')
})

check('★ formatCommand 会给带空格的参数加引号', () => {
  // 不加引号的话 `--name my app` 会被拆成两个参数
  assert.equal(formatCommand(['sh', '-c', 'echo a && b']), "sh -c 'echo a && b'")
  assert.equal(formatCommand(['git', 'commit', '-m', 'fix: a b']), "git commit -m 'fix: a b'")
})

check('★ formatCommand 认得 shell 元字符（不能裸着拼出去）', () => {
  // 这些裸着写会**改变语义**：管道、重定向、变量、通配符
  assert.equal(formatCommand(['ls', '|', 'wc']), "ls '|' wc")
  assert.equal(formatCommand(['echo', '$HOME']), "echo '$HOME'")
  assert.equal(formatCommand(['rm', '*.log']), "rm '*.log'")
  assert.equal(formatCommand(['a', 'b>c']), "a 'b>c'")
  assert.equal(formatCommand(['echo', '`id`']), "echo '`id`'")
})

check('★ formatCommand 处理单引号与空参数', () => {
  // 单引号里不能再放单引号，标准写法是 ''' 收尾再续上
  assert.equal(formatCommand(['echo', "it's"]), `echo 'it'\\''s'`)
  // 空参数不写成 '' 的话会**整个消失**（参数个数变了）
  assert.equal(formatCommand(['cmd', '', 'x']), "cmd '' x")
})

check('commandLine 优先用用户敲的原文', () => {
  // 终端命令的 argv 是 `[zsh, '-lc', 那一行]`，铺出来用户会看到 shell 壳
  const record = {
    argv: ['/bin/zsh', '-lc', 'echo hi'],
    command: 'echo hi',
  }
  assert.equal(commandLine(record), 'echo hi')
  // 扫描出来的候选没有 command，argv 就是命令本身
  assert.equal(commandLine({ argv: ['pnpm', 'run', 'dev'] }), 'pnpm run dev')
})

check('isTerminal 只看 terminal 标记', () => {
  assert.equal(isTerminal({ terminal: true }), true)
  assert.equal(isTerminal({}), false)
  assert.equal(isTerminal({ terminal: false }), false)
})

process.stdout.write('\n── 阶段 8：终端用哪个 shell ──\n')

check('★ 认得 zsh / bash，但**不认** fish', () => {
  assert.equal(loginShell({ SHELL: '/bin/zsh' }), '/bin/zsh')
  assert.equal(loginShell({ SHELL: '/usr/local/bin/bash' }), '/usr/local/bin/bash')
  // fish 的 -c 不是 POSIX 语义：`export A=1`、`2>&1` 全不一样，
  // 拿它执行用户照着教程敲的命令只会得到一堆语法错误
  assert.equal(loginShell({ SHELL: '/usr/local/bin/fish' }), '/bin/sh')
  assert.equal(loginShell({ SHELL: '/bin/nu' }), '/bin/sh')
})

check('SHELL 没设或为空时退回 /bin/sh', () => {
  assert.equal(loginShell({}), '/bin/sh')
  assert.equal(loginShell({ SHELL: '' }), '/bin/sh')
})

process.stdout.write('\n── 阶段 5：并发上限与排队 ──\n')

/** 造一个队列项。 */
function entry(id, dependsOn = [], expectedPort) {
  return { id, label: id, dependsOn, ...(expectedPort === undefined ? {} : { expectedPort }) }
}

/** 全都能发车。 */
const alwaysReady = () => true

check('上限 3：第 4 条拿不到槽位', () => {
  const q = new RunQueue()
  for (const id of ['a', 'b', 'c', 'd']) q.enqueue(entry(id))
  assert.equal(q.takeNext(3, alwaysReady)?.id, 'a')
  assert.equal(q.takeNext(3, alwaysReady)?.id, 'b')
  assert.equal(q.takeNext(3, alwaysReady)?.id, 'c')
  assert.equal(q.takeNext(3, alwaysReady), undefined, '★ 第 4 条必须排队')
  assert.equal(q.queuedCount, 1)
  assert.equal(q.activeCount, 3)
})

check('★ 让出槽位后下一条立刻能发车', () => {
  const q = new RunQueue()
  for (const id of ['a', 'b', 'c', 'd']) q.enqueue(entry(id))
  for (let i = 0; i < 3; i += 1) q.takeNext(3, alwaysReady)
  assert.equal(q.takeNext(3, alwaysReady), undefined)
  q.release('a')
  assert.equal(q.takeNext(3, alwaysReady)?.id, 'd')
})

check('上限 ≤0 表示不限', () => {
  const q = new RunQueue()
  for (const id of ['a', 'b', 'c', 'd', 'e']) q.enqueue(entry(id))
  for (let i = 0; i < 5; i += 1) assert.notEqual(q.takeNext(0, alwaysReady), undefined)
  assert.equal(q.takeNext(0, alwaysReady), undefined)
})

check('位置是 1 起的，且随前面的人发车而变小', () => {
  const q = new RunQueue()
  for (const id of ['a', 'b', 'c']) q.enqueue(entry(id))
  assert.equal(q.positionOf('a'), 1)
  assert.equal(q.positionOf('c'), 3)
  q.takeNext(1, alwaysReady)
  assert.equal(q.positionOf('b'), 1, '★ a 发车后 b 变成第 1')
  assert.equal(q.positionOf('c'), 2)
  assert.equal(q.positionOf('a'), undefined, '发车了的没有队列位置')
})

check('★ 依赖没满足的不发车，但后面能发的可以跳队', () => {
  const q = new RunQueue()
  q.enqueue(entry('redis')) // 中间件，没依赖
  q.enqueue(entry('user', ['redis']))
  q.enqueue(entry('loner')) // 无关的，不该被前面的挡住

  // 第一轮：redis 和 loner 能发，user 不能
  assert.equal(q.takeNext(3, (e) => e.dependsOn.length === 0)?.id, 'redis')
  assert.equal(q.takeNext(3, (e) => e.dependsOn.length === 0)?.id, 'loner')
  assert.equal(q.takeNext(3, (e) => e.dependsOn.length === 0), undefined)
  assert.deepEqual(q.pendingEntries().map((e) => e.id), ['user'])

  // redis 就绪之后
  assert.equal(q.takeNext(3, () => true)?.id, 'user')
})

check('依赖全部满足才发车（两个中间件）', () => {
  const q = new RunQueue()
  q.enqueue(entry('app', ['nacos', 'mysql']))
  assert.equal(q.takeNext(3, () => false), undefined)
  assert.equal(q.takeNext(3, (e) => e.dependsOn.includes('nacos') && !e.dependsOn.includes('mysql')), undefined)
  assert.equal(q.takeNext(3, () => true)?.id, 'app')
})

check('remove 能把排队的摘掉，槽位不受影响', () => {
  const q = new RunQueue()
  q.enqueue(entry('a'))
  q.enqueue(entry('b'))
  assert.equal(q.remove('b'), true)
  assert.equal(q.remove('zzz'), false)
  assert.deepEqual(q.pendingEntries().map((e) => e.id), ['a'])
  assert.equal(q.activeCount, 0)
})

check('clear 清空排队并释放所有槽位', () => {
  const q = new RunQueue()
  q.enqueue(entry('a'))
  q.enqueue(entry('b'))
  q.takeNext(1, alwaysReady)
  const drained = q.clear()
  assert.deepEqual(drained.map((e) => e.id), ['b'], '已经发车的不在排队里')
  assert.equal(q.queuedCount, 0)
  assert.equal(q.activeCount, 0, '★ 槽位要一起放掉，否则下次 pump 会以为还满着')
})

process.stdout.write('\n── 阶段 5：什么叫"落定" ──\n')

check('★ running 算落定（槽位在启动完成时就该让出去）', () => {
  assert.equal(isSettled('running'), true)
})

check('failed / stopped 算落定', () => {
  assert.equal(isSettled('failed'), true)
  assert.equal(isSettled('stopped'), true)
})

check('★ queued / starting / stopping 不算落定（还占着槽位）', () => {
  assert.equal(isSettled('queued'), false)
  assert.equal(isSettled('starting'), false)
  assert.equal(isSettled('stopping'), false)
})

process.stdout.write('\n── 阶段 5：queued 状态也要有中文 ──\n')

check('queued 有中文', () => {
  assert.equal(STATUS_TEXT.queued, 'queued')
})

process.stdout.write('\n── 阶段 6：registry.readLogs（run_logs 工具在用）──\n')

check('run 不在内存里时返回空增量，但游标原样带回', () => {
  const registry = new RunRegistry()
  // 从没见过的 id
  const chunk = registry.readLogs('run_nope_1', 42)
  assert.equal(chunk.id, 'run_nope_1')
  assert.equal(chunk.text, '')
  assert.equal(chunk.lossy, false)
  // ★ 游标必须原样带回：重置成 0 的话调用方会以为"日志从头开始了"，
  //   于是把已经读过的内容再读一遍
  assert.equal(chunk.cursor, 42)
})

check('★ readLogs 是只读的，不会把日志"读走"', () => {
  const registry = new RunRegistry()
  // 没有实例时两次调用结果一致（说明没有副作用状态）
  const a = registry.readLogs('run_x_1', 0)
  const b = registry.readLogs('run_x_1', 0)
  assert.deepEqual(a, b)
})

check('readLogs 认得 history 里的 run（落盘过的 spill 路径要带出来）', () => {
  const registry = new RunRegistry()
  // history 在 TS 里是私有的，运行时是个普通 Map —— 这里直接塞一条
  assert.ok(registry.history instanceof Map, 'history 应该是个 Map，否则这条测试是空转的')
  registry.history.set('run_h_1', { id: 'run_h_1', logSpillPath: '/tmp/x.log' })
  const chunk = registry.readLogs('run_h_1', 7)
  assert.equal(chunk.cursor, 7)
  assert.equal(chunk.text, '')
  // ★ 断言 spillPath 带出来了 —— 不然上面那句 set 有没有生效根本看不出来
  assert.equal(chunk.spillPath, '/tmp/x.log')
})

process.stdout.write('\n── 票 04：启动来源（ADR-0006） ──\n')

check('★ 来源种类默认：旧记录 / 未知 → unknown（引用稳定，不是每条造一个对象）', () => {
  assert.deepEqual(originOf({}), { source: 'unknown' })
  assert.equal(originOf({}), UNKNOWN_RUN_ORIGIN, '旧记录的缺省来源必须引用稳定')
  const mine = { source: 'gutter', label: 'App.java' }
  assert.equal(originOf({ origin: mine }), mine, '有 origin 时必须原样返回（label 不能丢）')
})

check('★ 来源只来自调用方：显式 origin 原样用；Maven 的 key 启发式已删除（不再按 key 猜）', () => {
  const maven = { source: 'maven', label: 'order-service package' }
  assert.equal(startOriginOf({ origin: maven }), maven, '显式来源必须原样返回（label 不能丢）')
  // 票 05：Maven 控制器现在显式带 origin，宿主不再按「kind=maven + key=maven:*」猜。
  assert.deepEqual(
    startOriginOf({ kind: 'maven', key: 'maven::test' }),
    UNKNOWN_RUN_ORIGIN,
    '旧的 key 前缀启发式必须删掉 —— 否则 AI run_start 的 maven 请求会被误标成 Maven',
  )
  assert.deepEqual(startOriginOf({ kind: 'maven' }), UNKNOWN_RUN_ORIGIN)
  assert.deepEqual(startOriginOf({ kind: 'node' }), UNKNOWN_RUN_ORIGIN)
  assert.equal(startOriginOf({ kind: 'node' }), UNKNOWN_RUN_ORIGIN, '缺省来源必须引用稳定')
})

check('★★ 注册表转发：请求里的 origin 原样进 RunRecord（Maven 来源不再由宿主猜）', async () => {
  const registry = new RunRegistry()
  const spawns = []
  /** 假子进程：只要不真的起进程，记录/来源在 `start()` 返回前就已就位。 */
  const ctx = {
    subprocess: {
      spawn(options) {
        spawns.push([...options.argv])
        return {
          done: new Promise(() => undefined),
          terminate() {},
          async waitForExit() {
            return true
          },
          collected: {
            stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          },
        }
      },
    },
  }
  const defaults = { logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000, maxConcurrentRuns: 0, middlewareReadyMs: 1000 }
  const origin = { source: 'maven', label: 'order-service package' }
  const result = registry.start(
    ctx,
    { label: 'Maven: order-service [package]', kind: 'maven', module: 'order-service', argv: ['true'], cwd: '/tmp', origin },
    defaults,
  )
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(result.run.origin, origin, '显式来源必须进实例记录')
  // 没有显式来源的 Maven 形状请求 → unknown（删掉启发式后的安全降级）。
  const unlabeled = registry.start(
    ctx,
    { label: 'AI start', kind: 'maven', module: 'order-service', argv: ['true'], cwd: '/tmp', key: 'maven::package' },
    defaults,
  )
  assert.equal(unlabeled.run.origin, undefined, '宿主不再替调用方编来源（unknown 由 originOf 兜底展示）')
  // 收掉假进程的定时器（这里不 await：`check()` 是同步断言助手）。
  void registry.stopAll(ctx)
})

process.stdout.write('\n── 票 06：槽位复用（同配置再启动先停旧实例）──\n')

/** 造一个假子进程 / ctx（不起真进程；terminate 记账并让 done 落定）。 */
function fakeSubprocessCtx() {
  const terminations = []
  const ctx = {
    subprocess: {
      spawn(options) {
        /** 让 `instance.onExit` 真的跑一次（真实 provider 在进程退出时 resolve）。 */
        let settle = () => undefined
        const done = new Promise((resolve) => {
          settle = () => resolve({ exitCode: 0, signal: null })
        })
        return {
          done,
          terminate() {
            terminations.push([...options.argv])
            settle()
          },
          async waitForExit() {
            await done
            return true
          },
          collected: {
            stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          },
        }
      },
    },
  }
  return { ctx, terminations }
}

/** 启动用默认值。 */
const REUSE_DEFAULTS = { logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000, maxConcurrentRuns: 0, middlewareReadyMs: 1000 }

await checkAsync('★ 同槽位（同配置）再启动：先停旧实例，新实例照常起来（不是 refuse）', async () => {
  const registry = new RunRegistry()
  const { ctx, terminations } = fakeSubprocessCtx()
  const request = { label: 'demo', kind: 'custom', module: '', configId: 'cfg_1', argv: ['java', 'App'], cwd: '/tmp' }

  const first = await registry.startReplacing(ctx, request, REUSE_DEFAULTS)
  assert.equal(first.ok, true, first.reason)
  const second = await registry.startReplacing(ctx, { ...request, argv: ['java', 'App', '--x'] }, REUSE_DEFAULTS)
  assert.equal(second.ok, true, '同槽位再启动必须被接受（替换旧实例，而不是 refuse）')
  assert.notEqual(second.run.id, first.run.id, '新实例 id：日志从头输出、槽位键不变')
  assert.equal(registry.get(first.run.id).record.status, 'stopped', '旧实例必须先停掉')
  assert.equal(terminations.length, 1, '旧进程必须真的被终止（否则两个 Spring Boot 抢端口）')
  assert.equal(registry.get(second.run.id).live, true, '新实例在跑')
  assert.equal(
    registry.list().filter((record) => record.id === first.run.id).length,
    1,
    '旧实例作为历史留在列表里（槽位只有一个，历史实例仍可保留）',
  )
  // 槽位键稳定：两次启动归一到同一个槽位（窗口/行数都不变）。
  assert.equal(slotKeyOf(first.run), slotKeyOf(second.run))
  await registry.stopAll(ctx)
})

await checkAsync('不同槽位再启动互不影响：旧的还在跑', async () => {
  const registry = new RunRegistry()
  const { ctx, terminations } = fakeSubprocessCtx()
  const one = await registry.startReplacing(
    ctx,
    { label: 'app-one', kind: 'custom', module: '', configId: 'cfg_1', argv: ['java', 'One'], cwd: '/tmp' },
    REUSE_DEFAULTS,
  )
  const two = await registry.startReplacing(
    ctx,
    { label: 'app-two', kind: 'custom', module: '', configId: 'cfg_2', argv: ['java', 'Two'], cwd: '/tmp' },
    REUSE_DEFAULTS,
  )
  assert.equal(one.ok, true)
  assert.equal(two.ok, true)
  assert.equal(terminations.length, 0, '不同槽位不能互相停')
  assert.equal(registry.get(one.run.id).live, true, '另一个槽位的实例必须还在跑')
  assert.equal(registry.get(two.run.id).live, true)
  await registry.stopAll(ctx)
})

await checkAsync('没有配置的槽位（Maven 联合键）同样按槽位复用', async () => {
  const registry = new RunRegistry()
  const { ctx, terminations } = fakeSubprocessCtx()
  const request = { label: 'mvn package', kind: 'maven', module: 'order', entryPoint: 'package', argv: ['mvn', 'package'], cwd: '/tmp' }
  const first = await registry.startReplacing(ctx, request, REUSE_DEFAULTS)
  const second = await registry.startReplacing(ctx, request, REUSE_DEFAULTS)
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(terminations.length, 1, '同一 Maven 目标再执行 = 同一槽位，旧执行先停')
  await registry.stopAll(ctx)
})

await check('`start()`（同步入口）保持原语义：并发重复启动仍被 refuse 挡住', () => {
  const registry = new RunRegistry()
  const { ctx } = fakeSubprocessCtx()
  const request = { label: 'dup', kind: 'custom', module: '', configId: 'cfg_dup', argv: ['true'], cwd: '/tmp' }
  const first = registry.start(ctx, request, REUSE_DEFAULTS)
  assert.equal(first.ok, true)
  const duplicate = registry.start(ctx, request, REUSE_DEFAULTS)
  assert.equal(duplicate.ok, false, '同步入口不做停旧：并发/其它路径仍由 refuse 兜底')
  void registry.stopAll(ctx)
})

check('★ RunInstance：构造时传入的来源进记录；setOrigin 只补一次（先到先得）', () => {
  const instance = new RunInstance('run_origin_1', {
    label: 'x', kind: 'maven', module: 'x', argv: ['true'], cwd: '/tmp',
    logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000,
    origin: { source: 'gutter' },
  })
  assert.deepEqual(instance.record.origin, { source: 'gutter' })
  assert.equal(instance.setOrigin({ source: 'services' }), false, '已有来源时不能覆盖')
  assert.deepEqual(instance.record.origin, { source: 'gutter' })

  const late = new RunInstance('run_origin_2', {
    label: 'x', kind: 'maven', module: 'x', argv: ['true'], cwd: '/tmp',
    logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000,
  })
  assert.equal(late.record.origin, undefined, '旧记录形状：没有 origin 字段')
  assert.equal(late.setOrigin({ source: 'run-config' }), true)
  assert.deepEqual(late.record.origin, { source: 'run-config' })
})

check('★★ runSchema 落盘/读回不丢 origin（过滤式 schema 的经典坑）', () => {
  const base = {
    id: 'run_schema_1', label: 'x', kind: 'maven', module: '', argv: ['true'], cwd: '/tmp',
    status: 'running', ports: [], startedAt: 1, logBytes: 0, logLossy: false,
  }
  const parsed = runSchema.parse({ ...base, origin: { source: 'maven', label: 'mvn test' } })
  assert.deepEqual(parsed.origin, { source: 'maven', label: 'mvn test' })
  const legacy = runSchema.parse(base)
  assert.equal(legacy.origin, undefined, '旧记录不该被 schema 补默认值（与"显式 unknown"区分）')
  assert.equal(reviveRecord(base).origin, undefined)
})

check('★ RunRegistry.setOrigin：补来源并返回新快照；未知实例返回 undefined', () => {
  const registry = new RunRegistry()
  const instance = new RunInstance('run_reg_origin', {
    label: 'x', kind: 'maven', module: 'x', argv: ['true'], cwd: '/tmp',
    logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000,
  })
  registry.instances.set('run_reg_origin', instance)
  const updated = registry.setOrigin('run_reg_origin', { source: 'ai' })
  assert.deepEqual(updated.origin, { source: 'ai' })
  assert.deepEqual(instance.record.origin, { source: 'ai' })
  assert.equal(registry.setOrigin('run_nope', { source: 'ai' }), undefined)
  assert.equal(registry.setOrigin('run_reg_origin', { source: 'maven' }), undefined, '已有来源时不再覆盖')
})

check('★ runSignature 含来源：后置补写的 origin 必须能推给客户端', () => {
  const base = {
    id: 'run_sig_1', label: 'x', kind: 'maven', module: '', argv: ['true'], cwd: '/tmp',
    status: 'running', ports: [], startedAt: 1, logBytes: 0, logLossy: false,
  }
  const unknown = runSignature([base])
  const known = runSignature([{ ...base, origin: { source: 'services' } }])
  assert.notEqual(unknown, known, '指纹不含 origin 的话 runs/live 不会推这一帧')
})

process.stdout.write('\n── 票 04：启动前编译作为实例的「初始日志」──\n')

/** 一段像样的启动前编译块（真实形状：命令行 + cwd/选择方式 + 编译输出尾巴）。 */
const INITIAL_LOG =
  'Before launch: /opt/maven/bin/mvn -q -o -pl order-service -DskipTests -Dmaven.compiler.debug=true compile\n' +
  '  (selection=-pl, cwd=D:/work)\n' +
  '[INFO] BUILD SUCCESS\n'

check('★ RunInstance：initialLog 进记录，并种进日志缓冲开头（第一次读就拿到）', () => {
  const instance = new RunInstance('run_ilog_1', {
    label: 'x', kind: 'maven', module: 'order-service', argv: ['java', 'App'], cwd: '/tmp',
    logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000,
    initialLog: INITIAL_LOG,
  })
  assert.equal(instance.record.initialLog, INITIAL_LOG, '记录里要带上（落盘与刷新后还在靠它）')
  assert.equal(instance.logCursor, INITIAL_LOG.length, '游标要把初始日志算进去（否则控制台第一帧是空的）')
  const first = instance.readLogs(0)
  assert.equal(first.text, INITIAL_LOG, '从 cursor 0 读到的就是整块初始日志')
  assert.equal(first.lossy, false, '4KB 以内不该触发 lossy')
  assert.equal(instance.readLogs(first.cursor).text, '', '同一订阅者第二次读不能重复拿到')
})

check('★ RunInstance：没有 initialLog → 记录没有该字段、日志缓冲仍是空的（不出现空块）', () => {
  const instance = logOnlyInstance()
  assert.equal('initialLog' in instance.record, false, '没有编译步骤时字段必须**不存在**（不是空串）')
  assert.equal(instance.logCursor, 0)
  assert.equal(instance.readLogs(0).text, '')
  // 空串与省略等价：调用方传 '' 也不能种出一行空白。
  const empty = new RunInstance('run_ilog_empty', {
    label: 'x', kind: 'maven', module: 'x', argv: ['true'], cwd: '/tmp',
    logMaxBytes: 1024, logSpillBytes: 0, graceMs: 1000, initialLog: '',
  })
  assert.equal('initialLog' in empty.record, false)
  assert.equal(empty.logCursor, 0)
})

await checkAsync('★ 启动路径：StartRunRequest.initialLog → 记录 + 控制台流的第一块文本', async () => {
  const registry = new RunRegistry()
  const { ctx } = fakeSubprocessCtx()
  const started = registry.start(
    ctx,
    { label: 'demo', kind: 'custom', module: '', configId: 'cfg_ilog', argv: ['java', 'App'], cwd: '/tmp', initialLog: INITIAL_LOG },
    REUSE_DEFAULTS,
  )
  assert.equal(started.ok, true, started.reason)
  assert.equal(started.run.initialLog, INITIAL_LOG, '启动请求里的初始日志必须进实例记录')
  // 控制台流（`runs/console`）就是从 `registry.frame(游标表)` 出来的：新订阅者从 0 读。
  const frame = registry.frame(new Map())
  const chunk = frame.logs.find((entry) => entry.id === started.run.id)
  assert.ok(chunk !== undefined, '新实例的第一帧必须带一段日志（就是初始日志）')
  assert.equal(chunk.text, INITIAL_LOG, '流出来的第一块文本 = 初始日志')
  // 再推一帧：没有新输出时不能把初始日志再发一遍。
  const next = registry.frame(new Map([[started.run.id, chunk.cursor]]))
  assert.equal(next.logs.find((entry) => entry.id === started.run.id), undefined, '初始日志只发一次')
  await registry.stopAll(ctx)
})

check('★ 落盘 schema：initialLog 在 runSchema 里（过滤式 schema 的经典坑）', () => {
  const record = {
    id: 'run_schema_ilog', label: 'x', kind: 'maven', module: 'x', argv: ['true'], cwd: '/tmp',
    status: 'stopped', ports: [], startedAt: 1, logBytes: 0, logLossy: false,
    initialLog: INITIAL_LOG,
  }
  assert.equal(runSchema.parse(record).initialLog, INITIAL_LOG, 'schema 少声明就是「磁盘上有、读回来没了」')
  assert.equal(reviveRecord(record).initialLog, INITIAL_LOG, 'reviveRecord 必须原样带回')
  // 旧记录（升级前落的盘）没有这个字段：不补默认值、不迁移。
  const legacy = { ...record }
  delete legacy.initialLog
  assert.equal(runSchema.parse(legacy).initialLog, undefined)
  assert.equal(reviveRecord(legacy).initialLog, undefined, '旧记录读回仍是 undefined（不是空串）')
})

check('★ initialLogOf：只收非空字符串（语言插件 → 宿主的跨包结构字段）', () => {
  assert.equal(initialLogOf({ initialLog: INITIAL_LOG }), INITIAL_LOG)
  assert.equal(initialLogOf({ initialLog: '' }), undefined, '空串 = 没有编译块')
  assert.equal(initialLogOf({}), undefined)
  assert.equal(initialLogOf({ initialLog: 42 }), undefined)
  assert.equal(initialLogOf(undefined), undefined)
  assert.equal(initialLogOf(null), undefined)
  assert.equal(initialLogOf('Before launch: x'), undefined, '字符串请求不是请求对象')
})

// ───────────── ADR-0016：run 子进程输出强制 UTF-8 + banner 过滤 ─────────────

/** 造一份 run 参数（不真起进程）。 */
function encodingOptions(overrides = {}) {
  return {
    label: 'Maven: root [package]',
    kind: 'maven',
    module: '',
    argv: ['mvn', 'package'],
    cwd: '/tmp',
    logMaxBytes: 4096,
    logSpillBytes: 0,
    graceMs: 1000,
    ...overrides,
  }
}

/** 从同一份参数造实例（日志过滤测试用）。 */
function encodingInstance(overrides = {}) {
  return new RunInstance('run_log_1', encodingOptions(overrides))
}

/** 假 handle：stdout 按游标给完整文本（`readFrom` 不是消费式读，与真 reader 一致）。 */
function fakeLogHandle(text) {
  return {
    collected: {
      stdout: {
        readFrom: (from) => ({ text: text.slice(from), nextOffset: text.length, lossy: false }),
      },
      stderr: undefined,
    },
  }
}

check('★ 所有 run 的 spawn 环境都带 UTF-8 控制台参数（以后新插件不用自己记得加）', () => {
  const env = spawnEnvOf(encodingOptions())
  /*
   * 只有 Windows 需要注入：UTF-16 控制台 + 默认 GBK 管道编码是 Windows 的问题；
   * macOS/Linux 的管道本来就是 UTF-8，`spawnEnvOf` 返回 undefined = 不覆盖父环境。
   * 之前的断言无条件要求 env 存在，在非 Windows 上必红（与注入逻辑本身无关）。
   */
  if (process.platform === 'win32') {
    assert.ok(env !== undefined, 'Windows 上必须注入')
    assert.match(env.JAVA_TOOL_OPTIONS, /-Dstdout\.encoding=UTF-8/u)
    assert.match(env.JAVA_TOOL_OPTIONS, /-Dsun\.stdout\.encoding=UTF-8/u)
    assert.equal(env.PYTHONIOENCODING, 'utf-8')
    // 只动控制台流：file.encoding 会改变应用读写文件的默认字符集。
    assert.ok(!env.JAVA_TOOL_OPTIONS.includes('file.encoding'))
  }
})

check('★ 交互式终端不注入（不污染用户 shell / 不改变终端里的 Java 行为）', () => {
  assert.equal(spawnEnvOf(encodingOptions({ terminal: true })), undefined)
  const own = { FOO: '1' }
  assert.deepEqual(spawnEnvOf(encodingOptions({ terminal: true, env: own })), own)
})

check('★ run 日志里摘掉 "Picked up JAVA_TOOL_OPTIONS"，真实输出一行不少', () => {
  const instance = encodingInstance()
  instance.handle = fakeLogHandle('Picked up JAVA_TOOL_OPTIONS: -Dstdout.encoding=UTF-8\n[INFO] 构建成功\n')
  instance.drainLog()
  const text = instance.readLogs(0).text
  assert.ok(!text.includes('Picked up JAVA_TOOL_OPTIONS'), `banner 没摘掉：${text}`)
  assert.match(text, /\[INFO\] 构建成功/u)
})

/*
 * ★★ 真机回归（起真进程）：调试启动的 JVM 停在断点上时，用户点「跳过」会
 *    让应用打出第一行输出 —— 那一刻 run 状态已经是 `running`（活过宽限期的
 *    `alive` 就绪），随后日志轮询会 `touch()` 一次。旧代码把 `onSettle`
 *   当"进程没了"用，于是这一次 touch 就把调试会话（JDI 桥）收掉，JDWP 立刻
 *    放跑 `suspend=y` 的目标 VM：控制台出现 `hello world2/3` +
 *    `transport error 202 / VM_DEAD(112)`。
 *
 * 这条用例用**真实子进程**跑完整链路（活过 READY_ALIVE_MS → running →
 * 3s 后打出输出 → touch），钉住"running 之后的一次 touch 不算结束"。
 */
await checkAsync('★★ 真进程：running 之后的日志 touch 不触发 onStopped；进程退出才触发', async () => {
  const { spawn } = await import('node:child_process')

  /**
   * 把真实子进程包成 `SubprocessHandle` 形状（只实现 RunInstance 用到的部分）。
   * @param {object} options - 传给 provider 的 spawn 规格。
   */
  function realHandle(options) {
    const [command, ...args] = options.argv
    const child = spawn(command, args, { cwd: options.cwd })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    const done = new Promise((resolve) => {
      child.on('exit', (exitCode, signal) => resolve({ exitCode, signal }))
    })
    return {
      done,
      terminate: () => child.kill(),
      waitForExit: async () => true,
      collected: {
        stdout: { readFrom: (from) => ({ text: stdout.slice(from), nextOffset: stdout.length, lossy: false }) },
        stderr: { readFrom: (from) => ({ text: stderr.slice(from), nextOffset: stderr.length, lossy: false }) },
      },
    }
  }

  const spawnBridge = (options) => realHandle(options)
  const ctx = { subprocess: { spawn: spawnBridge } }
  const registry = new RunRegistry()
  const started = registry.start(
    ctx,
    {
      label: 'debug demo',
      kind: 'maven',
      module: '',
      // 3s 后才打出第一行（此时状态已经是 running，因为 alive 就绪是 2.5s）。
      argv: [process.execPath, '-e', "setTimeout(() => console.log('hello world'), 3000); setTimeout(() => {}, 4600)"],
      cwd: process.cwd(),
    },
    { logMaxBytes: 64 * 1024, logSpillBytes: 0, graceMs: 1000, maxConcurrentRuns: 0, middlewareReadyMs: 1000 },
  )
  assert.equal(started.ok, true, started.reason)
  const instance = registry.get(started.run.id)
  let stopped = 0
  instance.onStopped(() => {
    stopped += 1
  })

  await new Promise((resolve) => setTimeout(resolve, 3_200))
  assert.equal(instance.record.status, 'running', `活过宽限期应算 running（实际 ${instance.record.status}）`)
  assert.equal(instance.settled, true, 'running 让出启动槽位')
  // 日志轮询是 200ms 一次：等到第一行真的进日志（那一次 touch 就是旧代码收桥的时刻）。
  for (let waited = 0; waited < 2_000 && !instance.readLogs(0).text.includes('hello world'); waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.ok(instance.readLogs(0).text.includes('hello world'), '第一行输出应已进日志（这就是那次 touch）')
  assert.equal(stopped, 0, 'running 之后的 touch 不能算"结束"，否则调试会话会被误收')

  // 进程在 4.6s 自行退出（exit 0）。
  for (let waited = 0; waited < 3_000 && instance.record.status !== 'stopped'; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(instance.record.status, 'stopped')
  assert.equal(stopped, 1, '进程退出才算结束')
  assert.equal(instance.record.exitCode, 0)
})

process.stdout.write('\n── ★ compose 兜底不得冒充归属事实（D1/D5）──\n')

/** 造一个 compose 实例（不真启动进程）：pid / 状态 / 已有端口由用例摆好。 */
function composeInstance(ports = []) {
  const instance = new RunInstance('run_compose_1', {
    label: 'redis',
    kind: 'compose',
    module: 'redis',
    argv: ['docker', 'compose', 'up', 'redis'],
    cwd: '/tmp',
    expectedPort: 16379,
    logMaxBytes: 1024,
    logSpillBytes: 0,
    graceMs: 1000,
  })
  instance.record = { ...instance.record, pid: 4242, status: 'starting', ports }
  return instance
}

/** 假 ctx：lsof 返回给定输出（空 = 进程组里没查到），nc 返回给定结果。 */
function probeCtx({ lsof = '', nc = true } = {}) {
  return {
    subprocess: {
      spawn(spec) {
        const text = spec.argv[0] === 'lsof' ? lsof : ''
        return {
          done: Promise.resolve({ exitCode: spec.argv[0] === 'nc' && !nc ? 1 : 0 }),
          terminate() {},
          collected: {
            stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) },
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          },
        }
      },
    },
  }
}

await checkAsync('★ compose 兜底：TCP 通的 expectedPort 记 expected，不冒充 probe', async () => {
  const instance = composeInstance()
  await instance.pollPorts(probeCtx())
  assert.deepEqual(
    instance.record.ports.map((port) => [port.port, port.source]),
    [[16379, 'expected']],
    'expectedPort 只是配置线索，不能写成归属事实 probe',
  )
  assert.equal(instance.record.readyVia, 'port')
})

await checkAsync('★ compose 兜底不压过真实 run-log：同端口日志线索保持 log', async () => {
  const instance = composeInstance([{ port: 16379, url: 'http://127.0.0.1:16379', source: 'log' }])
  await instance.pollPorts(probeCtx())
  assert.deepEqual(
    instance.record.ports.map((port) => [port.port, port.source]),
    [[16379, 'log']],
    '兜底只能补缺，不能把真实的日志线索改写成配置线索',
  )
})

await checkAsync('★ compose 兜底不压过真实 run-probe：同端口保持 probe', async () => {
  const instance = composeInstance([{ port: 16379, url: 'http://127.0.0.1:16379', source: 'probe' }])
  await instance.pollPorts(probeCtx())
  assert.deepEqual(
    instance.record.ports.map((port) => [port.port, port.source]),
    [[16379, 'probe']],
  )
})

process.stdout.write('\n── ★ 端口轮询节奏 / 停止清计时器（D6）──\n')

check('★ 下一个端口轮询间隔：前 60 秒 500ms，之后 2–3 秒', () => {
  assert.equal(nextPortPollMs(1_000, 1_000), 500, '刚启动：快档')
  assert.equal(nextPortPollMs(1_000, 60_999), 500, '启动窗口内仍是快档')
  assert.equal(nextPortPollMs(1_000, 61_000), 2500, '窗口结束：降到 2–3 秒')
  assert.equal(nextPortPollMs(1_000, 600_000), 2500, '稳态一直慢档')
})

/** 造一个真 start 但不真退出的 ctx：记录 spawn，用来观察停止后的轮询。 */
function pollTimingContext(spawns) {
  return {
    subprocess: {
      spawn(spec) {
        spawns.push([...spec.argv])
        const pidLine = 'DSH_DEVTOOLS_PID=4242\n'
        return {
          done: new Promise(() => undefined),
          terminate() {},
          async waitForExit() {
            return true
          },
          collected: {
            // 第一行给 pid 探测行：没有 pid 时 pollPorts 会直接返回，观察不到 lsof。
            stdout: {
              readFrom: (offset) => ({
                text: offset === 0 ? pidLine : '',
                nextOffset: pidLine.length,
                lossy: false,
              }),
            },
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          },
        }
      },
    },
  }
}

await checkAsync('★ stop 立即清掉端口轮询计时器：停止后不再 spawn lsof', async () => {
  const spawns = []
  const ctx = pollTimingContext(spawns)
  const instance = new RunInstance('run_poll_stop', {
    label: 'node-service',
    kind: 'node',
    module: '',
    argv: ['node', 'server.js'],
    cwd: '/tmp',
    logMaxBytes: 1024,
    logSpillBytes: 0,
    graceMs: 1000,
  })
  instance.start(ctx)
  try {
    assert.notEqual(instance.portTimer, undefined, '运行中应有端口轮询计时器')
    await instance.stop(ctx)
    assert.equal(instance.portTimer, undefined, 'stop 必须清掉端口轮询计时器')
    // 和在途 pollPorts 的 finally 竞争：stopping 之后不允许再排下一轮。
    instance.schedulePortPoll(ctx)
    assert.equal(instance.portTimer, undefined, 'stopping 状态不得重新排端口轮询')

    // 快档是 500ms：如果计时器没清，这里会看到一次 `lsof`。
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(
      spawns.filter((argv) => argv[0] === 'lsof').length,
      0,
      '实例已在 stopping/stopped，不得继续反查端口',
    )
  } finally {
    // 这个假 handle 的 done 不会自己结束：手动收掉日志/就绪计时器，避免测试挂住。
    instance.onExit(0, null)
  }
})

await checkAsync('★ 快窗口从真正 spawn 起算：排队很久的实例启动后仍按 500ms 反查', async () => {
  const spawns = []
  const ctx = pollTimingContext(spawns)
  const instance = new RunInstance('run_poll_queued', {
    label: 'queued-service',
    kind: 'node',
    module: '',
    argv: ['node', 'server.js'],
    cwd: '/tmp',
    logMaxBytes: 1024,
    logSpillBytes: 0,
    graceMs: 1000,
  })
  // 批量启动里排了 2 分钟队：创建时间早于真正 spawn，不能吃掉启动快窗口。
  instance.record = { ...instance.record, startedAt: Date.now() - 120_000 }
  instance.start(ctx)
  try {
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.ok(
      spawns.some((argv) => argv[0] === 'lsof'),
      '快窗口应从实际 spawn 起算（否则排队久的实例一启动就落在 2.5s 慢档）',
    )
  } finally {
    instance.onExit(0, null)
  }
})

process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
