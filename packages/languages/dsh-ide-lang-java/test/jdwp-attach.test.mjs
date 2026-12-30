/**
 * 票 06 前置 spike：**给运行中的 JVM 动态挂 JDWP** 的工具测试。
 *
 * ## 这份测试在验证什么（以及为什么有"负向"断言）
 *
 * 2024 年的 JDK 21（HotSpot/Windows，Linux 同理）上，`bin/jdwp.dll` 只导出
 * `Agent_OnLoad` / `Agent_OnUnload` / `debugInit_startDebuggingViaCommand`，
 * **没有 `Agent_OnAttach`**，所以 `VirtualMachine.loadAgentLibrary("jdwp", ...)`
 * 必然抛 `_Agent_OnAttach@12 is not available in jdwp`。这不是本工具的 bug，是
 * JDK 的能力边界。测试因此分两半：
 *
 * - **负向**：plain JVM 上 `attachJdwp()` 必须诚实返回 `jdwp-no-onattach`，提示
 *   里要带可行替代路径（启动时 `onjcmd=y` + `jcmd VM.start_java_debugging`）；
 * - **正向**：用 `onjcmd=y` 预装的 JVM 走 `startPreloadedJdwp()` → JDWP 监听 →
 *   真正的 JDI `SocketAttach` → `redefineClasses` 改方法体 → 目标进程行为变化
 *   （`TICK ... v2`）。这条链路就是票 06 若坚持 JDI 路线时可用的形态。
 *
 * 无 JDK / 非 Windows / 缺 `jdk.attach`（JRE、jlink 精简运行时）时**跳过真机用例**，
 * 并打印明确的 SKIP 原因（不静默通过）。
 *
 * 纯逻辑部分（参数拼装、输出解析、失败归类）不依赖 JDK，永远运行。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, connect } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  attachJdwp,
  classifyHelperStderr,
  jcmdFor,
  jdwpAttachOptions,
  jdwpLoadedFromDynlibs,
  parseAttachOutput,
  parseJcmdStartOutput,
  startPreloadedJdwp,
} from '../lib/dev/jdwp-attach-tool.js'
import { debugJdwpArg, onjcmdJdwpArg } from '../lib/dev/jdwp-launch-args.js'

let passed = 0
let failed = 0
let skipped = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown} fn - 断言体。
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

/** 打印一条带原因的 SKIP（跳过不是通过：原因必须可见）。 */
function skip(name, reason) {
  skipped += 1
  process.stdout.write(`  - SKIP ${name}: ${reason}\n`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ───────────────────────── ① 纯逻辑：参数 / 输出解析（不需要 JDK） ─────────────────────────

await check('jdwpAttachOptions：固定 dt_socket + server=y + suspend=n + 回环地址', () => {
  assert.equal(
    jdwpAttachOptions(5005),
    'transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005',
  )
  assert.match(jdwpAttachOptions(1), /suspend=n/u, 'suspend=y 会挂住应用，绝不能用')
  assert.throws(() => jdwpAttachOptions(0), RangeError)
  assert.throws(() => jdwpAttachOptions(65_536), RangeError)
  assert.throws(() => jdwpAttachOptions(1.5), RangeError)
})

await check('★ 生产启动参数（onjcmdJdwpArg / debugJdwpArg）与真机集成用同一份拼法', () => {
  // 运行 / 热更新：预装 JDWP，不监听（真机用例 B 就用这条串启动目标 JVM）。
  assert.equal(
    onjcmdJdwpArg(5005),
    '-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005,onjcmd=y',
  )
  // 调试：suspend=y 等 attach，不带 onjcmd。
  assert.equal(
    debugJdwpArg(5005),
    '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5005',
  )
  assert.doesNotMatch(debugJdwpArg(5005), /onjcmd/u)
  assert.throws(() => onjcmdJdwpArg(0), RangeError)
  assert.throws(() => debugJdwpArg(65_536), RangeError)
})

await check('parseAttachOutput：OK <port>', () => {
  assert.deepEqual(parseAttachOutput('OK 5005\n'), { ok: true, port: 5005 })
  // helper 之前可能有别的输出（JDK 警告等），只认整行
  assert.deepEqual(parseAttachOutput('some warning\nOK 5005\n'), { ok: true, port: 5005 })
  assert.equal(parseAttachOutput('OK 0\n')?.code, 'agent-load-failed')
  assert.equal(parseAttachOutput('OK 99999\n')?.code, 'agent-load-failed')
})

await check('parseAttachOutput：FAIL <code>: <原因>', () => {
  const portUsed = parseAttachOutput('FAIL port-in-use: 127.0.0.1:5005 cannot be bound: Address already in use\n')
  assert.equal(portUsed?.ok, false)
  assert.equal(portUsed?.code, 'port-in-use')
  assert.match(portUsed?.error ?? '', /already in use/u)

  const noOnAttach = parseAttachOutput('FAIL jdwp-no-onattach: _Agent_OnAttach@12 is not available in jdwp\n')
  assert.equal(noOnAttach?.code, 'jdwp-no-onattach')
  assert.match(noOnAttach?.error ?? '', /Agent_OnAttach/u)
  assert.match(noOnAttach?.error ?? '', /onjcmd/u, '失败信息必须带可行替代路径')

  for (const [text, code] of [
    ['FAIL not-hotspot: jvm.dll not loaded by target process\n', 'not-hotspot'],
    ['FAIL no-attach-module: no jdk.attach\n', 'no-attach-module'],
    ['FAIL permission: Access is denied\n', 'permission'],
    ['FAIL already-loaded: already has a JDWP listener\n', 'already-loaded'],
    ['FAIL target-not-running: no such process\n', 'target-not-running'],
  ]) {
    const parsed = parseAttachOutput(text)
    assert.equal(parsed?.code, code, text)
  }

  // 未来 JDK 新增的失败码不能把整条结果弄丢：归到 attach-failed，但保留原因。
  const unknown = parseAttachOutput('FAIL some-new-reason: boom\n')
  assert.equal(unknown?.code, 'attach-failed')
  assert.equal(unknown?.error, 'boom')

  assert.equal(parseAttachOutput(''), undefined)
  assert.equal(parseAttachOutput('random chatter\n'), undefined)
})

await check('classifyHelperStderr：helper 连 main 都进不去时也要归类', () => {
  const noModule = classifyHelperStderr(
    'Error: LinkageError occurred while loading main class JdwpAttachTool\n' +
      '\tjava.lang.NoClassDefFoundError: com/sun/tools/attach/VirtualMachine\n',
  )
  assert.equal(noModule?.code, 'no-attach-module')
  assert.match(noModule?.error ?? '', /jdk\.attach/u)

  assert.equal(classifyHelperStderr('Error: Could not find or load main class JdwpAttachTool').code, 'helper-failed')
  assert.equal(classifyHelperStderr('java.io.IOException: Access is denied').code, 'permission')
  assert.equal(classifyHelperStderr('java.io.IOException: no such process').code, 'target-not-running')
  assert.equal(
    classifyHelperStderr('com.sun.tools.attach.AttachNotSupportedException: jvm.dll not loaded by target process').code,
    'not-hotspot',
  )
  assert.equal(classifyHelperStderr('nothing to see here'), undefined)
})

await check('jdwpLoadedFromDynlibs：从 jcmd VM.dynlibs 判断是否已装 JDWP', () => {
  const windows = `1234:\nDynamic libraries:\n0x1 - 0x2 \tD:\\env\\jdk-21.0.2\\bin\\jdwp.dll\n0x3 - 0x4 \tD:\\env\\jdk-21.0.2\\bin\\jvm.dll\n`
  assert.equal(jdwpLoadedFromDynlibs(windows), true)
  const linux = `1234:\nDynamic libraries:\n0x1 - 0x2 \t/usr/lib/jvm/jdk-21/lib/libjdwp.so\n`
  assert.equal(jdwpLoadedFromDynlibs(linux), true)
  const withoutJdwp = `1234:\nDynamic libraries:\n0x1 - 0x2 \tD:\\jdk\\bin\\jvm.dll\n`
  assert.equal(jdwpLoadedFromDynlibs(withoutJdwp), false)
  assert.equal(jdwpLoadedFromDynlibs('no such process\n'), undefined)
})

await check('parseJcmdStartOutput：启动 / 已启动 / 不可用都要能区分', () => {
  const started = parseJcmdStartOutput(
    '1234:\nDebugging has been started.\nTransport : dt_socket\nAddress : 127.0.0.1:5005\n',
  )
  assert.equal(started?.ok, true)
  assert.equal(started?.port, 5005)
  assert.equal(started?.alreadyActive, undefined)

  const active = parseJcmdStartOutput(
    '1234:\nDebugging is already active.\nTransport : dt_socket\nAddress : 127.0.0.1:5005\n',
  )
  assert.equal(active?.ok, true)
  assert.equal(active?.port, 5005)
  assert.equal(active?.alreadyActive, true)

  const notLoaded = parseJcmdStartOutput('1234:\nDebugging has not been started: Could not find jdwp agent.\n')
  assert.equal(notLoaded?.code, 'jdwp-not-loaded')
  assert.match(notLoaded?.error ?? '', /onjcmd/u)

  assert.equal(
    parseJcmdStartOutput('1234:\njava.lang.IllegalArgumentException: Unknown diagnostic command\n').code,
    'start-unsupported',
  )
  assert.equal(parseJcmdStartOutput('java.io.IOException: no such process\n').code, 'target-not-running')
  assert.equal(
    parseJcmdStartOutput(
      'Debugging has been started.\nTransport : dt_shmem\nAddress : javadebug\n',
    ).code,
    'start-unsupported',
    '非 dt_socket 传输没有 TCP 端口，必须明确拒绝',
  )
  assert.equal(parseJcmdStartOutput('random chatter\n'), undefined)
})

await check('jcmdFor：从 java 路径推 jcmd；裸命令名退回 PATH', () => {
  const suffix = process.platform === 'win32' ? 'jcmd.exe' : 'jcmd'
  assert.equal(jcmdFor(path.join(path.sep, 'jdk21', 'bin', 'java')), path.join(path.sep, 'jdk21', 'bin', suffix))
  assert.equal(jcmdFor('java'), 'jcmd')
})

await check('attachJdwp：非法 pid / 端口直接拒绝，不 spawn 任何进程', async () => {
  const spawns = []
  const host = {
    runCommand: async (argv) => {
      spawns.push(argv)
      return { code: 1, out: '', err: '', timedOut: false }
    },
  }
  assert.equal((await attachJdwp(host, 'java', 'javac', 0, 5005)).code, 'invalid-input')
  assert.equal((await attachJdwp(host, 'java', 'javac', 123, 0)).code, 'invalid-input')
  assert.equal(spawns.length, 0)
})

// ───────────────────────── ② 真机集成（Windows + 完整 JDK 才跑） ─────────────────────────

/** 带超时的子进程执行（真机测试自己的 runCommand）。 */
function run(argv, options = {}) {
  const timeoutMs = options.timeoutMs ?? 60_000
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: options.cwd ?? os.tmpdir(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid)
    }, timeoutMs)
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (err += chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: -1, out, err: `${err}${String(error)}`, timedOut: false })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out, err, timedOut })
    })
  })
}

/** 杀掉进程树（Windows：taskkill /T；其它平台：SIGKILL）。 */
function killTree(pid) {
  if (pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
  } else {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

/**
 * 起一个长跑 JVM，收集输出并提供 waitFor。
 * @param {string[]} argv - 完整命令行。
 * @param {string} cwd - 工作目录。
 */
function spawnJvm(argv, cwd) {
  const child = spawn(argv[0], argv.slice(1), {
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const record = { child, pid: child.pid, out: '', err: '', waiters: [] }
  const onData = (chunk) => {
    record.out += chunk
    for (const waiter of [...record.waiters]) {
      const match = waiter.regex.exec(record.out)
      if (match !== null) {
        record.waiters.splice(record.waiters.indexOf(waiter), 1)
        waiter.resolve(match[0])
      }
    }
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', (chunk) => (record.err += chunk))
  child.on('exit', (code) => {
    for (const waiter of [...record.waiters]) {
      waiter.reject(new Error(`target exited early (${String(code)}): ${record.err}`))
    }
    record.waiters = []
    record.exitCode = code
  })
  return record
}

/** 等进程输出匹配正则。 */
function waitFor(record, regex, timeoutMs, what) {
  const matched = regex.exec(record.out)
  if (matched !== null) return Promise.resolve(matched[0])
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}\n--- out ---\n${record.out}\n--- err ---\n${record.err}`)), timeoutMs)
    record.waiters.push({
      regex,
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
  })
}

/** 找一个当前可绑定的回环端口。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** 一次带超时的 TCP 连接尝试。 */
function canConnect(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/** 起一个占住端口的 TCP 监听。 */
async function occupyPort(port) {
  const server = createServer((socket) => socket.destroy())
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return server
}

/** 本机可用的真实 `DevRuntimeHost`（工具只用 runCommand）。 */
function realHost() {
  return {
    settings: () => ({
      devEnabled: true,
      devJavaPath: '',
      devMavenCommand: 'mvn',
      devJdwpPort: 5005,
      devJvmArgs: [],
      devExtraClasspath: [],
      devCompileTimeoutMs: 60_000,
      devDebounceMs: 0,
      devJrebelJar: '',
      devUseJbr: false,
      devAllowOnline: false,
    }),
    toolchain: async () => ({}),
    runCommand: async (argv, options) => run([...argv], { cwd: options.cwd, timeoutMs: options.timeoutMs }),
    startRun: async () => ({ ok: false, reason: 'not used by jdwp-attach-tool' }),
    watch: async () => ({ watchedPaths: [], close: () => undefined }),
    canListen: async () => true,
    findFreePort: async (preferred) => preferred,
    log: () => undefined,
  }
}

/** java / javac / jcmd 的可执行文件路径（Windows 带 .exe）。 */
function jdkExecutable(home, name) {
  return path.join(home, 'bin', process.platform === 'win32' ? `${name}.exe` : name)
}

/** 从 JAVA_HOME 或 PATH 里找本机 JDK。 */
function findJdk() {
  const homes = []
  for (const value of [process.env.JAVA_HOME, process.env.JDK_HOME]) {
    if (value !== undefined && value.trim() !== '') homes.push(value)
  }
  const suffix = process.platform === 'win32' ? 'java.exe' : 'java'
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') continue
    if (existsSync(path.join(dir, suffix))) homes.push(path.dirname(dir))
  }
  for (const home of [...new Set(homes)]) {
    const java = jdkExecutable(home, 'java')
    const javac = jdkExecutable(home, 'javac')
    if (existsSync(java) && existsSync(javac)) return { home, java, javac, jcmd: jdkExecutable(home, 'jcmd') }
  }
  return undefined
}

/**
 * 判断真机集成用例能否运行；不能时返回 SKIP 原因（必须可见）。
 * @returns `{ skip }` 或 `{ jdk }`。
 */
async function integrationEnvironment() {
  if (process.platform !== 'win32') {
    return { skip: `real-machine case is Windows-only (this host is ${process.platform}); the tool itself is platform-neutral` }
  }
  const jdk = findJdk()
  if (jdk === undefined) {
    return { skip: 'no full JDK found (JAVA_HOME/JDK_HOME unset and no java/javac on PATH)' }
  }
  const version = await run([jdk.javac, '-version'])
  const major = Number(/javac\s+(\d+)/u.exec(`${version.out}${version.err}`)?.[1] ?? '0')
  if (major < 17) {
    return { skip: `JDK ${major === 0 ? 'unknown' : String(major)} is too old: the helper needs javac --release 17 (${jdk.javac})` }
  }
  const modules = await run([jdk.java, '--list-modules'])
  const names = modules.out.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== '')
  const missing = ['jdk.attach', 'jdk.jdwp.agent', 'jdk.jdi'].filter(
    (name) => !names.some((line) => line.startsWith(`${name}@`)),
  )
  if (missing.length > 0) {
    return { skip: `JDK at ${jdk.home} is missing module(s) ${missing.join(', ')} (a JRE or a jlink image?)` }
  }
  const jdwpLibrary = process.platform === 'win32' ? path.join(jdk.home, 'bin', 'jdwp.dll') : path.join(jdk.home, 'lib', 'libjdwp.so')
  if (!existsSync(jdwpLibrary)) {
    return { skip: `JDK at ${jdk.home} has no JDWP agent library (${jdwpLibrary})` }
  }
  return { jdk }
}

/** Sleeper：每 100ms 打一行带版本号的 tick，用来观察 redefine 是否真的生效。 */
const SLEEPER_V1 = `public class Sleeper {
    public static String value() {
        return "v1";
    }

    public static void main(String[] args) throws Exception {
        System.out.println("PID " + ProcessHandle.current().pid());
        System.out.flush();
        int i = 0;
        while (true) {
            Thread.sleep(100);
            i++;
            System.out.println("TICK " + i + " " + value());
            System.out.flush();
        }
    }
}
`

/**
 * JDI 探针：真·SocketAttach，可选 redefine 一个类。
 * 用 JDK 21 的 `redefineClasses(Map<ReferenceType, byte[]>)` API（JDK 17 起）。
 */
const JDI_PROBE = `import com.sun.jdi.Bootstrap;
import com.sun.jdi.ReferenceType;
import com.sun.jdi.VirtualMachine;
import com.sun.jdi.connect.AttachingConnector;
import com.sun.jdi.connect.Connector;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.List;
import java.util.Map;

public final class JdiProbe {
  public static void main(String[] args) throws Exception {
    int port = Integer.parseInt(args[0]);
    AttachingConnector socket = null;
    for (AttachingConnector candidate : Bootstrap.virtualMachineManager().attachingConnectors()) {
      if (candidate.name().equals("com.sun.jdi.SocketAttach")) {
        socket = candidate;
        break;
      }
    }
    if (socket == null) {
      System.out.println("JDI_FAIL no SocketAttach connector");
      System.exit(2);
    }
    Map<String, Connector.Argument> arguments = socket.defaultArguments();
    arguments.get("hostname").setValue("127.0.0.1");
    arguments.get("port").setValue(String.valueOf(port));
    if (arguments.containsKey("timeout")) arguments.get("timeout").setValue("5000");
    VirtualMachine vm = socket.attach(arguments);
    try {
      System.out.println("JDI_OK " + vm.name());
      if (args.length > 1 && !args[1].isEmpty()) {
        int eq = args[1].indexOf('=');
        String name = args[1].substring(0, eq);
        List<ReferenceType> types = vm.classesByName(name);
        if (types.isEmpty()) {
          System.out.println("JDI_FAIL class not loaded: " + name);
          System.exit(2);
        }
        vm.redefineClasses(Map.of(types.get(0), Files.readAllBytes(Paths.get(args[1].substring(eq + 1)))));
        System.out.println("JDI_REDEFINED " + name);
      }
    } finally {
      vm.dispose();
    }
  }
}
`

/**
 * 真机集成主体：编译 Sleeper/JDI 探针，跑两个场景并清理现场。
 * @param {{home: string, java: string, javac: string, jcmd: string}} jdk - 本机 JDK。
 */
async function runIntegration(jdk) {
  const host = realHost()
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-jdwp-attach-test-'))
  const classesV1 = path.join(root, 'classes-v1')
  const classesV2 = path.join(root, 'classes-v2')
  const probeDir = path.join(root, 'probe')
  await Promise.all([mkdir(classesV1, { recursive: true }), mkdir(classesV2, { recursive: true }), mkdir(probeDir, { recursive: true })])

  try {
    // ── 编译现场：Sleeper v1 / v2 + JDI 探针 ──
    const sleeperSource = path.join(root, 'Sleeper.java')
    await writeFile(sleeperSource, SLEEPER_V1, 'utf8')
    let compiled = await run([jdk.javac, '-encoding', 'UTF-8', '-d', classesV1, sleeperSource], { cwd: root })
    assert.equal(compiled.code, 0, `Sleeper v1 compile failed: ${compiled.err}`)
    const v2Source = SLEEPER_V1.replace('return "v1";', 'return "v2";')
    assert.notEqual(v2Source, SLEEPER_V1, 'v2 source must differ from v1')
    await writeFile(sleeperSource, v2Source, 'utf8')
    compiled = await run([jdk.javac, '-encoding', 'UTF-8', '-d', classesV2, sleeperSource], { cwd: root })
    assert.equal(compiled.code, 0, `Sleeper v2 compile failed: ${compiled.err}`)
    await writeFile(sleeperSource, SLEEPER_V1, 'utf8')

    const probeSource = path.join(root, 'JdiProbe.java')
    await writeFile(probeSource, JDI_PROBE, 'utf8')
    compiled = await run([jdk.javac, '-encoding', 'UTF-8', '-d', probeDir, probeSource], { cwd: root })
    assert.equal(compiled.code, 0, `JDI probe compile failed: ${compiled.err}`)

    const sleeperClassV2 = path.join(classesV2, 'Sleeper.class')
    assert.ok(existsSync(sleeperClassV2), 'v2 Sleeper.class must exist')

    // ════════ 场景 A：plain JVM —— 动态加载 JDWP 不可行，且失败必须诚实、可区分 ════════
    await check('★ 真机 A：plain JVM 上动态挂 JDWP → FAIL jdwp-no-onattach，且目标不受影响', async () => {
      const port = await freePort()
      const target = spawnJvm(
        [jdk.java, '-Dfile.encoding=UTF-8', '-cp', classesV1, 'Sleeper'],
        root,
      )
      try {
        const pid = Number(/^PID (\d+)\r?$/mu.exec(await waitFor(target, /^PID \d+\r?$/mu, 15_000, 'Sleeper PID'))?.[1] ?? '0')
        assert.ok(pid > 0, 'must read the target pid')
        await waitFor(target, /^TICK \d+ v1\r?$/mu, 15_000, 'first v1 tick')
        const countTicks = () => (target.out.match(/^TICK /gmu) ?? []).length

        const attachStarted = Date.now()
        const attached = await attachJdwp(host, jdk.java, jdk.javac, pid, port)
        const attachMs = Date.now() - attachStarted
        assert.equal(attached.ok, false, 'JDK 21 cannot dynamically load JDWP; a green result would be a lie')
        assert.equal(attached.code, 'jdwp-no-onattach', `unexpected failure: ${String(attached.error)}`)
        assert.match(attached.error ?? '', /Agent_OnAttach/u, '失败原因要能指向 JDK 的真实边界')
        assert.match(attached.error ?? '', /onjcmd/u, '失败信息要给出可行替代路径')
        assert.equal(await canConnect(port), false, '失败后不能有 JDWP 端口在监听')
        const ticksBefore = countTicks()
        await sleep(300)
        assert.ok(countTicks() > ticksBefore, '失败的 attach 不能影响目标进程（仍在 tick）')
        process.stdout.write(`      （attach 失败归类耗时 ${String(attachMs)}ms）\n`)

        // 端口占用：在 helper 里先于 load 判出来
        const busyPort = await freePort()
        const server = await occupyPort(busyPort)
        try {
          const busy = await attachJdwp(host, jdk.java, jdk.javac, pid, busyPort)
          assert.equal(busy.ok, false)
          assert.equal(busy.code, 'port-in-use', `unexpected: ${String(busy.error)}`)
          assert.match(busy.error ?? '', new RegExp(String(busyPort), 'u'))
        } finally {
          server.close()
        }

        // 非 HotSpot 目标：用 jcmd 预判（target 进程不是 JVM）
        const other = spawn(
          process.platform === 'win32' ? 'powershell.exe' : 'sleep',
          process.platform === 'win32' ? ['-NoProfile', '-Command', 'Start-Sleep -Seconds 60'] : ['60'],
          { windowsHide: true, stdio: 'ignore' },
        )
        try {
          await sleep(300)
          const notJvm = await attachJdwp(host, jdk.java, jdk.javac, other.pid, await freePort())
          assert.equal(notJvm.ok, false)
          assert.equal(notJvm.code, 'not-hotspot', `unexpected: ${String(notJvm.error)}`)
        } finally {
          killTree(other.pid)
        }
      } finally {
        killTree(target.pid)
        await sleep(300)
      }
    })

    // ════════ 场景 B：onjcmd=y 预装 → jcmd 惰性启动 → JDI attach + redefine 端到端 ════════
    await check('★ 真机 B：onjcmd 预装 → startPreloadedJdwp → JDI redefine 生效（v1→v2）', async () => {
      const port = await freePort()
      const target = spawnJvm(
        [
          jdk.java,
          onjcmdJdwpArg(port),
          '-Dfile.encoding=UTF-8',
          '-cp',
          classesV1,
          'Sleeper',
        ],
        root,
      )
      try {
        const pid = Number(/^PID (\d+)\r?$/mu.exec(await waitFor(target, /^PID \d+\r?$/mu, 15_000, 'Sleeper PID'))?.[1] ?? '0')
        assert.ok(pid > 0, 'must read the target pid')
        await waitFor(target, /^TICK \d+ v1\r?$/mu, 15_000, 'first v1 tick')

        // onjcmd=y：agent 已装、但不监听
        assert.equal(await canConnect(port), false, 'onjcmd=y 只装载不监听：启动后端口必须还没开')
        const dynamic = await attachJdwp(host, jdk.java, jdk.javac, pid, await freePort())
        assert.equal(dynamic.ok, false)
        assert.equal(dynamic.code, 'already-loaded', `unexpected: ${String(dynamic.error)}`)
        assert.match(dynamic.error ?? '', /startPreloadedJdwp/u)

        // 支持的路径：jcmd 惰性启动监听
        const started = await startPreloadedJdwp(host, jdk.java, pid, port)
        assert.equal(started.ok, true, `startPreloadedJdwp failed: ${String(started.error)}`)
        assert.equal(started.port, port, '端口来自启动参数，必须与启动时配置一致')

        // 真·JDI SocketAttach + redefineClasses（端口可用性的权威验证，不是裸 TCP 探测）
        const redefine = await runWithJdiRetry(jdk, probeDir, port, `Sleeper=${sleeperClassV2}`)
        assert.match(redefine.out, /JDI_OK/u, `JDI attach failed: ${redefine.out}${redefine.err}`)
        assert.match(redefine.out, /JDI_REDEFINED Sleeper/u, `redefine failed: ${redefine.out}${redefine.err}`)

        // 行为变化是唯一可信的"端到端生效"证据
        await waitFor(target, /^TICK \d+ v2\r?$/mu, 10_000, 'tick with v2 after redefine')

        // 幂等：再调一次拿到 alreadyActive，端口不变
        const again = await startPreloadedJdwp(host, jdk.java, pid, port)
        assert.equal(again.ok, true, String(again.error))
        assert.equal(again.alreadyActive, true, '第二次调用应是 already active')
        assert.equal(again.port, port)

        // 调试器断开后监听 socket 仍在：可以再连一次（同一时刻只允许一条连接）
        const reconnected = await run([jdk.java, '-cp', probeDir, 'JdiProbe', String(port)], { cwd: root })
        assert.match(reconnected.out, /JDI_OK/u, `JDI reconnect failed: ${reconnected.out}${reconnected.err}`)
      } finally {
        killTree(target.pid)
        await sleep(400)
      }
      // 清理之后端口必须释放（进程生命周期 = 端口生命周期）
      assert.equal(await canConnect(port), false, 'JVM 退出后 JDWP 端口必须释放')
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * JDI 探针带重试地跑：jcmd 返回 "Debugging has been started" 后监听可能刚就绪。
 * @param {object} jdk - 本机 JDK。
 * @param {string} probeDir - JdiProbe.class 所在目录。
 * @param {number} port - JDWP 端口。
 * @param {string} [redefineArg] - `类名=class 路径`。
 */
async function runWithJdiRetry(jdk, probeDir, port, redefineArg) {
  let last
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const argv = [jdk.java, '-cp', probeDir, 'JdiProbe', String(port)]
    if (redefineArg !== undefined) argv.push(redefineArg)
    last = await run(argv, { cwd: probeDir })
    if (/JDI_OK/u.test(last.out)) return last
    await sleep(200)
  }
  return last
}

const environment = await integrationEnvironment()
if (environment.skip !== undefined) {
  skip('jdwp attach real-machine integration', environment.skip)
} else {
  await runIntegration(environment.jdk)
}

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed, ${String(skipped)} skipped\n`)
if (failed > 0) process.exitCode = 1
