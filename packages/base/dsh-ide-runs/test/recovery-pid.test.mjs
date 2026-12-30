/**
 * 票 13：**宿主重启后「有 dev 但没有 pid」的 run 的 pid 反查**（纯逻辑 + 可注入执行器）。
 *
 * 这一层的失败方式是"认错进程"或"假命中"，两种都比丢状态更糟 —— 所以测试围绕
 * 三条线：
 *
 * 1. **双证据才算命中**：`VM.command_line` 里 `java_command` 的某个参数必须
 *    **恰好等于**主类（子串不算），`jvm_args` 必须有精确的
 *    `address=127.0.0.1:<期望端口>`（50050 不算 5005、0.0.0.0 不算）；
 * 2. **不唯一不猜**：两个 JVM 同时命中 → `ambiguous`，调用方保守清 dev；
 * 3. **降级不抛**：没 jcmd / 命令失败 / 超时 / 输出不认识 → `not-found` /
 *    `unavailable`；工具链 jcmd 不可用时回退 PATH。
 *
 * 另外覆盖两条接线：
 * - `pidLookupInputOf`：从记录取证据（record.entryPoint + record.dev.debugEndpoint?.port）；
 * - `RunInstance.setPid` / `RunsService.backfillPidAfterStart`：启动路径后台补
 *   pid 并落盘（只补空位，不覆盖一手 pid）。
 *
 * 最后一条是**真机 jcmd 冒烟**（本机有 JDK 才跑，否则打印原因 skip，不假绿）。
 *
 * 跑法：`node test/recovery-pid.test.mjs`（已串进 package.json 的 test 脚本）。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

const { commandLineMatches, jcmdCandidatesOf, lookupPid, parseJcmdList, pidLookupInputOf, sameMainClass } = await import(
  '../lib/recovery-pid.js'
)
const { RunInstance } = await import('../lib/instance.js')
const { RunsService } = await import('../lib/service.js')

let passed = 0
let failed = 0
let skipped = 0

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

/** 一条 jcmd 调用结果。 */
function resultOf(overrides = {}) {
  return { code: 0, out: '', err: '', timedOut: false, ...overrides }
}

/**
 * 可注入的假 jcmd 执行器。
 * @param respond - `(argv) => JcmdResult`（抛错模拟 ENOENT）。
 * @returns 执行器 + 调用记录。
 */
function fakeExecutor(respond) {
  const calls = []
  return {
    calls,
    async run(argv, timeoutMs) {
      calls.push({ argv: [...argv], timeoutMs })
      return respond(argv)
    },
  }
}

/** `jcmd -l` 的典型输出（含 jcmd 自己那条）。 */
const LIST_OUTPUT = [
  '1234 com.shop.OrderServiceApplication',
  '2000 jdk.jcmd/sun.tools.jcmd.JCmd -l',
  '3000 com.other.OtherApplication',
  '',
].join('\n')

/**
 * `VM.command_line` 的典型输出（Windows JDK 21 实测格式）。
 * @param pid - 进程号。
 * @param options - 主类 / JDWP 端口 / 额外参数。
 */
function commandLineOutput(pid, options) {
  const port = options.port ?? 5005
  return [
    `${pid}:`,
    'VM Arguments:',
    `jvm_args: -Dspring.devtools.restart.enabled=false -Dfile.encoding=UTF-8 -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${port},onjcmd=y `,
    `java_command: ${options.mainClass ?? 'com.shop.OrderServiceApplication'}`,
    'java_class_path (initial): D:/w/target/classes',
    'Launcher Type: SUN_STANDARD',
    '',
  ].join('\n')
}

// ───────────────────── 1. 纯解析 ─────────────────────

await check('★ parseJcmdList：解析 pid + jvm 名，跳过 jcmd 自己那条、噪声行与重复 pid', () => {
  const parsed = parseJcmdList(LIST_OUTPUT)
  assert.deepEqual(parsed, [
    { pid: 1234, name: 'com.shop.OrderServiceApplication' },
    { pid: 3000, name: 'com.other.OtherApplication' },
  ])
  assert.deepEqual(parseJcmdList(`\n   \nnot-a-jvm-line\n1234 foo\n1234 bar\n999 \n`), [{ pid: 1234, name: 'foo' }])
  assert.deepEqual(parseJcmdList(''), [])
})

await check('★ sameMainClass：主类精确匹配，模块化写法 module/mainClass 也认；子串不认', () => {
  assert.equal(sameMainClass('com.shop.A', 'com.shop.A'), true)
  assert.equal(sameMainClass('some.module/com.shop.A', 'com.shop.A'), true)
  assert.equal(sameMainClass('com.shop.AB', 'com.shop.A'), false)
  assert.equal(sameMainClass('com.shop.A2', 'com.shop.A'), false)
  assert.equal(sameMainClass('app.jar', 'com.shop.A'), false)
})

await check('★ jcmdCandidatesOf：工具链 java home/bin/jcmd 优先，PATH 的 jcmd 兜底；命令名不猜路径', () => {
  assert.deepEqual(jcmdCandidatesOf(['C:/jdk-21/bin/java'], 'win32'), ['C:/jdk-21/bin/jcmd.exe', 'jcmd'])
  assert.deepEqual(jcmdCandidatesOf(['/usr/lib/jvm/jdk21/bin/java'], 'linux'), ['/usr/lib/jvm/jdk21/bin/jcmd', 'jcmd'])
  // 同一路径重复 / 两个 java 同目录 → 去重；裸命令名（PATH 上的 java）只留 `jcmd`。
  assert.deepEqual(jcmdCandidatesOf(['C:/jdk/bin/java', 'C:/jdk/bin/java'], 'win32'), ['C:/jdk/bin/jcmd.exe', 'jcmd'])
  assert.deepEqual(jcmdCandidatesOf(['java', undefined, ''], 'linux'), ['jcmd'])
  // 不是 java 可执行文件时不冒猜同目录 jcmd。
  assert.deepEqual(jcmdCandidatesOf(['/opt/tool/bin/javaw'], 'linux'), ['jcmd'])
})

await check('★ pidLookupInputOf：从记录取主类 + JDWP 端口 + jcmd 候选；证据不足时 undefined（不猜）', () => {
  const record = {
    entryPoint: 'com.shop.A',
    argv: ['C:/jdk/bin/java', '@/tmp/dev.args'],
    dev: { debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 } },
  }
  assert.deepEqual(pidLookupInputOf(record, { platform: 'win32' }), {
    mainClass: 'com.shop.A',
    debugPort: 5005,
    jcmdCandidates: ['C:/jdk/bin/jcmd.exe', 'jcmd'],
  })
  assert.equal(pidLookupInputOf({ ...record, entryPoint: undefined }), undefined)
  assert.equal(pidLookupInputOf({ ...record, entryPoint: '   ' }), undefined)
  assert.equal(pidLookupInputOf({ ...record, dev: undefined }), undefined)
  assert.equal(pidLookupInputOf({ ...record, dev: { debugEndpoint: { transport: 'tcp', port: 0 } } }), undefined)
  assert.equal(pidLookupInputOf({ ...record, dev: { debugEndpoint: { transport: 'tcp', port: 70_000 } } }), undefined)
  // 工具链 java 作为第二优先来源（恢复路径拿不到工作区时省略）。
  assert.deepEqual(pidLookupInputOf({ ...record, argv: [] }, { platform: 'win32', java: 'C:/jdk/bin/java' }).jcmdCandidates, [
    'C:/jdk/bin/jcmd.exe',
    'jcmd',
  ])
})

// ───────────────────── 2. 双证据匹配（误判防护） ─────────────────────

await check('★★ commandLineMatches：主类 + address=127.0.0.1:<port> 双证据都命中才算', () => {
  assert.equal(commandLineMatches(commandLineOutput(1234, { port: 5005 }), 1234, 'com.shop.OrderServiceApplication', 5005), true)
  // 主类后面跟程序参数也认（java_command 是"主类 + 参数"）。
  assert.equal(
    commandLineMatches(
      commandLineOutput(1234, { port: 5005 }).replace('java_command: com.shop.OrderServiceApplication', 'java_command: com.shop.OrderServiceApplication --server.port=8080'),
      1234,
      'com.shop.OrderServiceApplication',
      5005,
    ),
    true,
  )
})

await check('★★ commandLineMatches：端口不匹配 / 端口前缀相同（50050）→ 不算命中', () => {
  assert.equal(commandLineMatches(commandLineOutput(1234, { port: 5006 }), 1234, 'com.shop.OrderServiceApplication', 5005), false)
  assert.equal(commandLineMatches(commandLineOutput(1234, { port: 50_050 }), 1234, 'com.shop.OrderServiceApplication', 5005), false)
  // 端口只在 argv 里出现、不在 address= 标记里 → 不算（防止别的参数碰巧带端口）。
  assert.equal(
    commandLineMatches(commandLineOutput(1234, { port: 5006 }).replace('5006', '5005-extra'), 1234, 'com.shop.OrderServiceApplication', 5005),
    false,
  )
})

await check('★★ commandLineMatches：address 必须是 127.0.0.1（0.0.0.0 / localhost 不算）', () => {
  const text = commandLineOutput(1234, { port: 5005 }).replace('address=127.0.0.1:5005', 'address=0.0.0.0:5005')
  assert.equal(commandLineMatches(text, 1234, 'com.shop.OrderServiceApplication', 5005), false)
})

await check('★★ commandLineMatches：主类子串不算命中（com.shop.AB 不能冒充 com.shop.A）', () => {
  assert.equal(
    commandLineMatches(commandLineOutput(1234, { mainClass: 'com.shop.AB', port: 5005 }), 1234, 'com.shop.OrderServiceApplication', 5005),
    false,
  )
  assert.equal(
    commandLineMatches(commandLineOutput(1234, { mainClass: 'com.shop.OrderServiceApplicationExtra', port: 5005 }), 1234, 'com.shop.OrderServiceApplication', 5005),
    false,
  )
})

await check('★★ commandLineMatches：错误输出里同时出现主类与端口也不是命中（必须有 VM.command_line 的正常输出头）', () => {
  const errorText = [
    'Error: com.shop.OrderServiceApplication has address=127.0.0.1:5005',
    'java_command: com.shop.OrderServiceApplication',
    'jvm_args: -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005',
  ].join('\n')
  assert.equal(commandLineMatches(errorText, 1234, 'com.shop.OrderServiceApplication', 5005), false, '没有 `<pid>:` 头 = 不能证明是这个进程')
  // 头部 pid 对不上（jcmd 回显的其实是别的进程 / 拼错的输出）也不算。
  assert.equal(commandLineMatches(commandLineOutput(9999, { port: 5005 }), 1234, 'com.shop.OrderServiceApplication', 5005), false)
})

// ───────────────────── 3. 反查编排 ─────────────────────

await check('★★ lookupPid：唯一命中 —— 先按主类收窄候选，只对候选读 VM.command_line', async () => {
  const executor = fakeExecutor((argv) => {
    const args = argv.slice(1)
    if (args.join(' ') === '-l') return resultOf({ out: LIST_OUTPUT })
    if (args.join(' ') === '1234 VM.command_line') return resultOf({ out: commandLineOutput(1234, { port: 5005 }) })
    return resultOf({ out: commandLineOutput(Number(args[0]), { port: 1 }) })
  })
  const result = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['C:/jdk/bin/jcmd.exe', 'jcmd'] },
    executor.run,
  )
  assert.deepEqual(result, { kind: 'found', pid: 1234, jcmd: 'C:/jdk/bin/jcmd.exe' })
  assert.deepEqual(
    executor.calls.map((call) => call.argv),
    [['C:/jdk/bin/jcmd.exe', '-l'], ['C:/jdk/bin/jcmd.exe', '1234', 'VM.command_line']],
    '同主类候选只有 1234（3000 是别的主类、2000 是 jcmd 自己）→ 只查一次；工具链 jcmd 命中后不回退 PATH',
  )
  assert.equal(executor.calls[0].timeoutMs > 0, true, '必须带超时（失败/超时按查不到处理）')
})

await check('★ lookupPid：`jcmd -l` 名字认不出主类（jar / 未知启动方式）→ 退回全部候选，靠 command_line 双证据认', async () => {
  const list = ['1234 order-service.jar', '2000 jdk.jcmd/sun.tools.jcmd.JCmd -l', ''].join('\n')
  const executor = fakeExecutor((argv) => {
    const args = argv.slice(1)
    if (args.join(' ') === '-l') return resultOf({ out: list })
    return resultOf({ out: commandLineOutput(Number(args[0]), { port: 5005 }) })
  })
  const result = await lookupPid({ mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['jcmd'] }, executor.run)
  assert.deepEqual(result, { kind: 'found', pid: 1234, jcmd: 'jcmd' })
})

await check('★★ lookupPid：不命中 —— 主类对但端口不同 / 端口对但主类不同 → not-found（不猜）', async () => {
  const sameMainWrongPort = fakeExecutor((argv) => {
    const args = argv.slice(1)
    if (args.join(' ') === '-l') return resultOf({ out: '1234 com.shop.OrderServiceApplication\n' })
    return resultOf({ out: commandLineOutput(1234, { port: 6006 }) })
  })
  const first = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['jcmd'] },
    sameMainWrongPort.run,
  )
  assert.equal(first.kind, 'not-found')
  assert.match(first.reason, /address=127\.0\.0\.1:5005/u)

  const otherMain = fakeExecutor((argv) => {
    const args = argv.slice(1)
    if (args.join(' ') === '-l') return resultOf({ out: '1234 com.other.OtherApplication\n' })
    // 端口对上了，但主类不是期望的那个 → 不能算这条 run。
    return resultOf({ out: commandLineOutput(1234, { mainClass: 'com.other.OtherApplication', port: 5005 }) })
  })
  const second = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['jcmd'] },
    otherMain.run,
  )
  assert.equal(second.kind, 'not-found')
})

await check('★★ lookupPid：多个命中 = ambiguous（列出 pid、不挑）', async () => {
  const list = '1234 com.shop.OrderServiceApplication\n2001 com.shop.OrderServiceApplication\n'
  const executor = fakeExecutor((argv) => {
    const args = argv.slice(1)
    if (args.join(' ') === '-l') return resultOf({ out: list })
    return resultOf({ out: commandLineOutput(Number(args[0]), { port: 5005 }) })
  })
  const result = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['jcmd'] },
    executor.run,
  )
  assert.equal(result.kind, 'ambiguous')
  assert.deepEqual(result.pids, [1234, 2001])
  assert.match(result.reason, /refusing to guess/u)
})

await check('★★ lookupPid：工具链 jcmd 不可用（ENOENT）→ 回退 PATH 的 jcmd；两者都不可用 → unavailable', async () => {
  const fallback = fakeExecutor((argv) => {
    if (argv[0] !== 'jcmd') throw Object.assign(new Error('spawn jcmd ENOENT'), { code: 'ENOENT' })
    const args = argv.slice(1)
    if (args.join(' ') === '-l') return resultOf({ out: LIST_OUTPUT })
    return resultOf({ out: commandLineOutput(Number(args[0]), { port: 5005 }) })
  })
  const found = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['C:/jdk/bin/jcmd.exe', 'jcmd'] },
    fallback.run,
  )
  assert.deepEqual(found, { kind: 'found', pid: 1234, jcmd: 'jcmd' })
  assert.equal(fallback.calls[0].argv[0], 'C:/jdk/bin/jcmd.exe', '工具链 jcmd 要先试（同源优先）')

  const none = fakeExecutor(() => {
    throw new Error('jcmd not found')
  })
  const unavailable = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['C:/jdk/bin/jcmd.exe', 'jcmd'] },
    none.run,
  )
  assert.equal(unavailable.kind, 'unavailable')
  assert.match(unavailable.reason, /could not be executed/u)
})

await check('★ lookupPid：VM.command_line 失败 / 超时 → 该候选不算命中；jcmd -l 非零 → 当成查不到/不可用', async () => {
  const timeouts = fakeExecutor((argv) => {
    const args = argv.slice(1)
    if (args.join(' ') === '-l') return resultOf({ out: '1234 com.shop.OrderServiceApplication\n' })
    return resultOf({ code: null, out: commandLineOutput(Number(args[0]), { port: 5005 }), timedOut: true })
  })
  const timedOut = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['jcmd'] },
    timeouts.run,
  )
  assert.equal(timedOut.kind, 'not-found', '超时的输出不可信（进程可能已经换了）')

  const failures = fakeExecutor((argv) => {
    const args = argv.slice(1)
    if (args.join(' ') === '-l') return resultOf({ out: '1234 com.shop.OrderServiceApplication\n' })
    return resultOf({ code: 1, out: commandLineOutput(Number(args[0]), { port: 5005 }), err: 'no such process' })
  })
  const failedLine = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['jcmd'] },
    failures.run,
  )
  assert.equal(failedLine.kind, 'not-found')

  const listFails = fakeExecutor((argv) => (argv.includes('-l') ? resultOf({ code: 2, err: 'jcmd unavailable' }) : resultOf({})))
  const unavailable = await lookupPid(
    { mainClass: 'com.shop.OrderServiceApplication', debugPort: 5005, jcmdCandidates: ['jcmd'] },
    listFails.run,
  )
  assert.equal(unavailable.kind, 'unavailable')
  assert.match(unavailable.reason, /-l failed/u)
})

await check('★ lookupPid：没有 jcmd 候选 / 没有 JVM / 非法端口 → 明确返回，不抛', async () => {
  const executor = fakeExecutor(() => resultOf({}))
  assert.equal((await lookupPid({ mainClass: 'com.shop.A', debugPort: 5005, jcmdCandidates: [] }, executor.run)).kind, 'unavailable')
  const noJvm = await lookupPid({ mainClass: 'com.shop.A', debugPort: 5005, jcmdCandidates: ['jcmd'] }, fakeExecutor(() => resultOf({ out: '' })).run)
  assert.equal(noJvm.kind, 'not-found')
  assert.match(noJvm.reason, /no running JVMs/u)
  const badPort = await lookupPid({ mainClass: 'com.shop.A', debugPort: 0, jcmdCandidates: ['jcmd'] }, executor.run)
  assert.equal(badPort.kind, 'not-found')
})

// ───────────────────── 4. 启动路径：后台补 pid 并落盘 ─────────────────────

/** 造一条 raw 热更新 run 的实例（`java @argfile` 启动、没有 pid）。 */
function devInstance(overrides = {}) {
  return new RunInstance('run_pid_1', {
    label: 'dev: demo',
    kind: 'maven',
    module: 'order-service',
    entryPoint: 'com.shop.OrderServiceApplication',
    argv: ['C:/jdk/bin/java', '@/tmp/dev.args'],
    cwd: 'D:/w/order-service',
    raw: true,
    logMaxBytes: 1024,
    logSpillBytes: 0,
    graceMs: 1000,
    dev: {
      runId: 'run_pid_1',
      label: 'demo',
      bootModule: 'order-service',
      mainClass: 'com.shop.OrderServiceApplication',
      phase: 'watching',
      strategy: 'jdi',
      debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
      watchedModules: [],
      warnings: [],
    },
    ...overrides,
  })
}

/** 只带 `backfillPidAfterStart` 需要的面的假 service（其余方法用原型）。 */
function fakeService() {
  const info = []
  return {
    info,
    ctx: {},
    log: {
      info(message) {
        info.push(message)
      },
      warn() {},
      debug() {},
    },
    async workspaceToolchainFor() {
      return { project: { config: {} }, workspace: { registry: { get: () => undefined, list: () => [] }, resolved: {} } }
    },
    defaults: RunsService.prototype.defaults,
    lookupPidFor: RunsService.prototype.lookupPidFor,
    backfillPidAfterStart: RunsService.prototype.backfillPidAfterStart,
  }
}

/**
 * 跑一次启动路径的补 pid（注入假反查，不依赖本机 JDK）。
 * @param instance - 实例。
 * @param lookup - 假反查。
 * @param service - 假 service。
 */
async function backfill(instance, lookup, service = fakeService()) {
  await RunsService.prototype.backfillPidAfterStart.call(service, instance, 'D:/w', lookup)
  return service
}

await check('★★ setPid：只补空位 —— 写入后落盘通知（onChange），绝不覆盖已有 pid / 非法 pid', () => {
  const instance = devInstance()
  let changes = 0
  instance.onChange(() => {
    changes += 1
  })
  assert.equal(instance.setPid(7777), true)
  assert.equal(instance.record.pid, 7777, '反查到的 pid 要进记录（随后 onChange → 落盘 + runs/live 推帧）')
  assert.equal(changes, 1, '写 pid 必须触发一次变更通知（否则不会落盘）')
  assert.equal(instance.setPid(8888), false, '一手 pid 存在时反查结果不能覆盖')
  assert.equal(instance.record.pid, 7777)
  assert.equal(instance.setPid(0), false, '非法 pid 不写')
  assert.equal(instance.setPid(-1), false)
  assert.equal(instance.record.pid, 7777)
})

await check('★★ backfillPidAfterStart：raw 启动无 pid + 反查命中 → 写回实例（并记日志）', async () => {
  const instance = devInstance()
  const service = await backfill(instance, async () => ({ kind: 'found', pid: 7777, jcmd: 'jcmd' }))
  assert.equal(instance.record.pid, 7777)
  assert.equal(service.info.some((message) => message.includes('pid=7777') && message.includes('run_pid_1')), true)
})

await check('★ backfillPidAfterStart：反查不命中 / 不唯一 → 静默降级（不写 pid、不改变状态）', async () => {
  for (const result of [
    { kind: 'not-found', reason: 'no JVM matches' },
    { kind: 'ambiguous', pids: [1, 2], reason: '2 JVMs match' },
    { kind: 'unavailable', reason: 'jcmd is unavailable' },
  ]) {
    const instance = devInstance()
    const statusBefore = instance.record.status
    await backfill(instance, async () => result)
    assert.equal(instance.record.pid, undefined)
    assert.equal(instance.record.status, statusBefore, '补 pid 失败不能影响 run 状态')
  }
  // 反查抛错也不能冒出未处理的 rejection。
  const instance = devInstance()
  await backfill(instance, async () => {
    throw new Error('executor exploded')
  })
  assert.equal(instance.record.pid, undefined)
})

await check('★ backfillPidAfterStart：已经有 pid / 不是热更新 run / 进程已退出 → 直接跳过反查', async () => {
  const withPid = devInstance()
  withPid.setPid(4242)
  const lookupCalls = []
  await backfill(withPid, async (record) => {
    lookupCalls.push(record.id)
    return { kind: 'found', pid: 7777, jcmd: 'jcmd' }
  })
  assert.deepEqual(lookupCalls, [], '有 pid 不该反查')
  assert.equal(withPid.record.pid, 4242)

  const plain = devInstance({ dev: undefined })
  await backfill(plain, async (record) => {
    lookupCalls.push(record.id)
    return { kind: 'found', pid: 7777, jcmd: 'jcmd' }
  })
  assert.deepEqual(lookupCalls, [], '没有 dev 状态（不是热更新 run）不需要 pid 反查')

  // 反查回来时进程已经退出：不能把 pid 写进一条已结束的记录。
  const dead = devInstance()
  dead.record = { ...dead.record, status: 'stopped', endedAt: Date.now() }
  await backfill(dead, async () => ({ kind: 'found', pid: 7777, jcmd: 'jcmd' }))
  assert.equal(dead.record.pid, undefined, '已结束的 run 不补 pid')
})

// ───────────────────── 5. 真机 jcmd（可选，缺环境明确 skip） ─────────────────────

/**
 * 真机执行器：真 spawn `jcmd` 并收集输出。
 * @param argv - 命令。
 * @param timeoutMs - 超时。
 * @returns 命令结果（spawn 失败时 code:null）。
 */
function realExecutor(argv, timeoutMs) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let timedOut = false
    let child
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (cause) {
      resolve({ code: null, out: '', err: String(cause), timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      out += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      err += String(chunk)
    })
    child.on('error', (cause) => {
      clearTimeout(timer)
      resolve({ code: null, out, err: `${err}${String(cause)}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out, err, timedOut })
    })
  })
}

await check('★ 真机 jcmd：jcmd -l 可执行且输出可解析；对不存在的主类反查为 not-found（不是 unavailable）', async () => {
  const listed = await realExecutor(['jcmd', '-l'], 10_000)
  if (listed.code !== 0) {
    skipped += 1
    process.stdout.write(`      ⊘ skip：本机没有可用的 jcmd（${listed.err.trim() || `exit ${String(listed.code)}`}）\n`)
    return
  }
  const parsed = parseJcmdList(listed.out)
  assert.equal(Array.isArray(parsed), true, 'jcmd -l 的输出必须能解析（空列表也算）')
  const result = await lookupPid(
    { mainClass: 'definitely.not.a.running.MainClass', debugPort: 65_111, jcmdCandidates: ['jcmd'] },
    realExecutor,
    { timeoutMs: 10_000 },
  )
  assert.equal(result.kind, 'not-found', `真实 jcmd 路径必须能跑通（返回 ${JSON.stringify(result)}）`)
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed, ${String(skipped)} skipped\n`)
if (failed > 0) process.exitCode = 1
