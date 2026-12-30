/**
 * **Java dev loop：给运行中的 JVM 动态挂 JDWP 的工具**（票 06 的可行性 spike 产物）。
 *
 * ## 实测结论（写死在文档里，避免下一个人再踩）
 *
 * 在 JDK 21（HotSpot / Windows，同样适用于 Linux）上，
 * `VirtualMachine.loadAgentLibrary("jdwp", "transport=dt_socket,...")` **不可行**：
 * `bin/jdwp.dll`（Linux 是 `lib/libjdwp.so`）只导出 `Agent_OnLoad` / `Agent_OnUnload` /
 * `debugInit_startDebuggingViaCommand`，**没有 `Agent_OnAttach`**。JVMTI 的动态加载
 * 入口正是 `Agent_OnAttach`，所以 Attach API 必然失败：
 *
 * ```
 * com.sun.tools.attach.AgentLoadException:
 *   _Agent_OnAttach@12 is not available in jdwp
 * ```
 *
 * `loadAgentPath(<绝对路径>/jdwp.dll)` 和 `jcmd <pid> JVMTI.agent_load jdwp.dll` 是
 * 同一条 JVMTI 加载路径，报同样的错。**JDK（21 及以前）没有"给运行中的 JVM
 * 动态启用 JDWP"的公开能力。**
 *
 * ## JDK 实际支持的一条路：启动时预装 + 用 jcmd 惰性启动
 *
 * 启动 JVM 时加
 * `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:<port>,onjcmd=y`：
 * JDWP 动态库会加载（`jcmd <pid> VM.dynlibs` 能看到 jdwp），但**不监听端口**；
 * 之后 `jcmd <pid> VM.start_java_debugging` 才真正开始监听（输出 `Address : ...`）。
 * 这就是 `startPreloadedJdwp()` 封装的行为，也是票 06 若坚持 JDI/热替换路线时
 * 唯一可用的"按需开启"形态（代价：启动命令行里仍有 `-agentlib:jdwp`，只是没有
 * 监听端口 / 不阻塞启动）。
 *
 * ## 失败原因必须可区分（票 06 验收）
 *
 * 单文件 Java 工具负责捕获并归类：
 * `not-hotspot`（非 HotSpot / jvm.dll 未加载）、`no-attach-module`（helper JVM 没有
 * jdk.attach）、`permission`（同用户/提权/受保护进程）、`port-in-use`（端口被占）、
 * `already-loaded`（目标已装过 JDWP，Node 侧用 `jcmd VM.dynlibs` 先判）、
 * `jdwp-no-onattach`（当前 JDK 的 jdwp 库没有 Agent_OnAttach，即上面的实测结论）。
 *
 * ## 端口与连接的生命周期（实测）
 *
 * - JDWP agent **不可卸载**：`VM.dynlibs` 里的 jdwp 直到 JVM 退出都在；没有对应的
 *   卸载命令，端口也不会因为友军断开而释放。
 * - `server=y` 的监听 socket 在 JDWP 启动后**一直存活**：调试器断开后端口仍可连，
 *   可以再连一次（同一时刻只允许一条连接）。
 * - `suspend=n` 表示 JDWP 启动时**不暂停**目标线程；`suspend=y` 会挂住应用直到
 *   调试器连上，热更新/按需开启的场景绝不能用 `suspend=y`。
 * - ⚠️ 不要用裸 TCP connect 探测 JDWP 端口是否就绪：JDWP 会把它当成一次失败的
 *   调试器握手，往目标进程的 stderr 打
 *   `Debugger failed to attach: handshake failed - connection prematurally closed`。
 *   所以本工具不在 helper 里做 TCP 探活；就绪性以 agent 加载/jcmd 输出为准，
 *   Node 侧集成测试用真正的 JDI SocketAttach 验证。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { DevRuntimeHost } from '../contracts.js'
import { runCommand } from './commands.js'

/** 动态加载 JDWP 失败时可复用的、面向用户的解释与替代方案。 */
export const JDWP_DYNAMIC_LOAD_HINT =
  'The JDK ships JDWP as a statically linked agent: its library exports Agent_OnLoad but not ' +
  'Agent_OnAttach, so a running HotSpot JVM cannot load it through the Attach API. Launch the ' +
  'target with -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:<port>,onjcmd=y ' +
  'and start it on demand with `jcmd <pid> VM.start_java_debugging`, or use a dynamically loaded ' +
  'Java (JPLIS) agent with Instrumentation.redefineClasses instead.'

/** 失败原因（稳定字符串，UI / 日志可据此分支，不要直接匹配 error 文本）。 */
export type JdwpAttachFailureCode =
  | 'invalid-input'
  | 'tool-compile-failed'
  | 'helper-failed'
  | 'not-hotspot'
  | 'no-attach-module'
  | 'permission'
  | 'port-in-use'
  | 'already-loaded'
  | 'target-not-running'
  | 'jdwp-no-onattach'
  | 'agent-init-failed'
  | 'agent-load-failed'
  | 'attach-failed'
  | 'jdwp-not-loaded'
  | 'start-unsupported'
  | 'start-failed'
  | 'jcmd-unavailable'

/** 一次挂 JDWP / 启动预装 JDWP 的结果。 */
export interface JdwpAttachResult {
  readonly ok: boolean
  /** 成功时**实际**可用的 JDWP 端口（预装模式以启动时配置的地址为准）。 */
  readonly port?: number
  /** 失败原因分类。 */
  readonly code?: JdwpAttachFailureCode
  /** 可读的失败原因 / 提示。 */
  readonly error?: string
  /** 预装模式下：JDWP 本来就处于活动状态（不是本次启动的）。 */
  readonly alreadyActive?: boolean
}

/** 单文件 Java 工具源码（只用 JDK 自带 API，ASCII 文本，避免 Windows 编码坑）。 */
const SOURCE = String.raw`import com.sun.tools.attach.AgentInitializationException;
import com.sun.tools.attach.AgentLoadException;
import com.sun.tools.attach.AttachNotSupportedException;
import com.sun.tools.attach.VirtualMachine;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.util.Properties;

public final class JdwpAttachTool {
  public static void main(String[] args) {
    if (args.length < 3) {
      fail("invalid-input", "usage: JdwpAttachTool <pid> <port> <jdwp options>");
      return;
    }
    int pid;
    int port;
    try {
      pid = Integer.parseInt(args[0]);
      port = Integer.parseInt(args[1]);
    } catch (NumberFormatException e) {
      fail("invalid-input", "pid and port must be integers: " + args[0] + ", " + args[1]);
      return;
    }
    String options = args[2];
    String bindError = portBusy(port);
    if (bindError != null) {
      fail("port-in-use", "127.0.0.1:" + port + " cannot be bound: " + bindError);
      return;
    }
    VirtualMachine vm = null;
    try {
      vm = VirtualMachine.attach(Integer.toString(pid));
      String existing = listenerAddress(vm);
      if (existing != null && !existing.isEmpty()) {
        fail("already-loaded", "the target already has a JDWP listener at " + oneLine(existing));
        return;
      }
      vm.loadAgentLibrary("jdwp", options);
      System.out.println("OK " + port);
    } catch (AttachNotSupportedException e) {
      String message = describe(e);
      if (isInvalidPid(message)) {
        fail("target-not-running", message);
      } else {
        fail("not-hotspot", "the target process is not an attachable HotSpot JVM: " + message);
      }
    } catch (AgentInitializationException e) {
      fail("agent-init-failed", "Agent_OnAttach failed (return code " + e.returnValue() + "): " + describe(e));
    } catch (AgentLoadException e) {
      String message = describe(e);
      if (isNoOnAttach(message)) {
        fail("jdwp-no-onattach", message);
      } else if (containsIgnoreCase(message, "already")) {
        fail("already-loaded", message);
      } else {
        fail("agent-load-failed", message);
      }
    } catch (NoClassDefFoundError e) {
      fail("no-attach-module", "the helper JVM has no jdk.attach module: " + describe(e));
    } catch (IOException e) {
      String message = describe(e);
      if (isPermission(message)) {
        fail("permission", message);
      } else if (isGone(message)) {
        fail("target-not-running", message);
      } else {
        fail("attach-failed", message);
      }
    } catch (Throwable t) {
      fail("attach-failed", t.getClass().getName() + ": " + describe(t));
    } finally {
      if (vm != null) {
        try {
          vm.detach();
        } catch (Throwable ignored) {
        }
      }
    }
  }

  private static String portBusy(int port) {
    ServerSocket socket;
    try {
      socket = new ServerSocket();
    } catch (IOException e) {
      return describe(e);
    }
    try {
      socket.setReuseAddress(false);
      socket.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port));
      return null;
    } catch (IOException e) {
      return describe(e);
    } finally {
      try {
        socket.close();
      } catch (IOException ignored) {
      }
    }
  }

  private static String listenerAddress(VirtualMachine vm) {
    try {
      Properties properties = vm.getSystemProperties();
      return properties.getProperty("sun.jdwp.listenerAddress");
    } catch (IOException e) {
      return null;
    }
  }

  private static boolean isNoOnAttach(String message) {
    return containsIgnoreCase(message, "agent_onattach") || containsIgnoreCase(message, "not available in jdwp");
  }

  private static boolean isInvalidPid(String message) {
    return containsIgnoreCase(message, "invalid process identifier");
  }

  private static boolean isPermission(String message) {
    return containsIgnoreCase(message, "access is denied")
        || containsIgnoreCase(message, "access denied")
        || containsIgnoreCase(message, "permission")
        || containsIgnoreCase(message, "privilege")
        || message.contains("\u62D2\u7EDD\u8BBF\u95EE");
  }

  private static boolean isGone(String message) {
    return containsIgnoreCase(message, "no such process")
        || containsIgnoreCase(message, "cannot find")
        || containsIgnoreCase(message, "not found")
        || containsIgnoreCase(message, "no longer available");
  }

  private static boolean containsIgnoreCase(String text, String needle) {
    return text != null && text.toLowerCase(java.util.Locale.ROOT).contains(needle.toLowerCase(java.util.Locale.ROOT));
  }

  private static String describe(Throwable t) {
    String message = t.getMessage();
    return oneLine(message == null || message.isEmpty() ? t.getClass().getName() : message);
  }

  private static String oneLine(String text) {
    String flat = text.replace('\r', ' ').replace('\n', ' ').trim();
    return flat.length() <= 500 ? flat : flat.substring(0, 500);
  }

  private static void fail(String code, String message) {
    System.out.println("FAIL " + code + ": " + oneLine(message));
    System.exit(2);
  }
}
`

/** 已知失败码（用于解析 helper 输出时校验）。 */
const FAILURE_CODES = new Set<string>([
  'invalid-input',
  'tool-compile-failed',
  'helper-failed',
  'not-hotspot',
  'no-attach-module',
  'permission',
  'port-in-use',
  'already-loaded',
  'target-not-running',
  'jdwp-no-onattach',
  'agent-init-failed',
  'agent-load-failed',
  'attach-failed',
  'jdwp-not-loaded',
  'start-unsupported',
  'start-failed',
  'jcmd-unavailable',
] satisfies JdwpAttachFailureCode[])

/** 失败结果。 */
function fail(code: JdwpAttachFailureCode, error: string): JdwpAttachResult {
  return { ok: false, code, error }
}

/** 输出尾部（错误信息有界，避免把整段日志塞进 UI）。 */
function tail(text: string, max = 600): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max)
}

/**
 * JDWP 的启动参数（attach 时传给 jdwp agent library）。
 *
 * `suspend=n` 是硬要求：`suspend=y` 会挂住目标应用直到调试器连上，热更新场景
 * 绝不能在应用线程上等调试器。
 * @param port - 本机回环端口（1..65535）。
 * @returns `transport=dt_socket,server=y,suspend=n,address=127.0.0.1:<port>`。
 */
export function jdwpAttachOptions(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`JDWP port must be an integer in 1..65535, got ${String(port)}`)
  }
  return `transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${String(port)}`
}

/**
 * 从 helper 的 stdout 解析结果（纯函数，单测不需要 JDK）。
 *
 * helper 只认两行：`OK <port>` / `FAIL <code>: <message>`；其余行（JDK 警告等）
 * 忽略。识别不了的输出返回 undefined，由调用方按 helper 启动失败处理。
 * @param stdout - helper 的标准输出。
 * @returns 解析结果；无法识别时为 undefined。
 */
export function parseAttachOutput(stdout: string): JdwpAttachResult | undefined {
  const ok = /^OK\s+(\d+)\s*$/mu.exec(stdout)
  if (ok?.[1] !== undefined) {
    const port = Number(ok[1])
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return fail('agent-load-failed', `The JDWP helper reported an invalid port: ${ok[1]}`)
    }
    return { ok: true, port }
  }
  const failed = /^FAIL\s+([a-z][a-z-]*):\s*(.*)$/mu.exec(stdout)
  if (failed?.[1] !== undefined) {
    const code = FAILURE_CODES.has(failed[1]) ? (failed[1] as JdwpAttachFailureCode) : 'attach-failed'
    const detail = (failed[2] ?? '').trim() || 'no detail from the JDWP helper'
    const error = code === 'jdwp-no-onattach' ? `${detail} ${JDWP_DYNAMIC_LOAD_HINT}` : detail
    return { ok: false, code, error }
  }
  return undefined
}

/**
 * helper **启动失败**（类都加载不了）时的归类（纯函数）。
 *
 * 典型场景：传入的 java 是 JRE / jlink 精简运行时，没有 `jdk.attach`；helper 在
 * `main` 之前就 `NoClassDefFoundError`，看不到 `FAIL ...` 行，只能看 stderr。
 * @param stderr - helper 进程的 stderr（可拼上 stdout）。
 * @returns 归类结果；没有可识别的特征时为 undefined。
 */
export function classifyHelperStderr(stderr: string): JdwpAttachResult | undefined {
  if (/NoClassDefFoundError|ClassNotFoundException/u.test(stderr) && /com[/.]sun[/.]tools[/.]attach/u.test(stderr)) {
    return fail(
      'no-attach-module',
      'The JVM used for the JDWP helper has no jdk.attach module (a JRE or a custom jlink image). ' +
        'Point the dev toolchain at a full JDK.',
    )
  }
  if (/Could not find or load main class|UnsupportedClassVersionError/u.test(stderr)) {
    return fail('helper-failed', `The JDWP helper could not be started: ${tail(stderr)}`)
  }
  if (/Access is denied|拒绝访问/u.test(stderr)) {
    return fail('permission', tail(stderr))
  }
  if (/jvm\.dll not loaded by target process|AttachNotSupportedException/u.test(stderr)) {
    return fail('not-hotspot', tail(stderr))
  }
  if (/no such process/u.test(stderr)) {
    return fail('target-not-running', tail(stderr))
  }
  return undefined
}

/**
 * 从 `jcmd <pid> VM.dynlibs` 的输出判断目标是否已加载 JDWP 动态库（纯函数）。
 *
 * 这是"目标已加载过 JDWP"的可靠判据：不论 JDWP 是启动参数装的还是 `onjcmd=y`
 * 预装的，`jdwp.dll` / `libjdwp.so` 都会出现在 dynlibs 里。
 * @param output - jcmd 的标准输出。
 * @returns 有结论时返回布尔；输出不像 dynlibs 时为 undefined。
 */
export function jdwpLoadedFromDynlibs(output: string): boolean | undefined {
  if (!/Dynamic libraries:/u.test(output)) return undefined
  return /[\\/](?:lib)?jdwp\.(?:dll|so|dylib)\b/iu.test(output)
}

/**
 * 从 `jcmd <pid> VM.start_java_debugging` 的输出解析结果（纯函数）。
 *
 * 成功输出形如：
 * ```
 * Debugging has been started.
 * Transport : dt_socket
 * Address : 127.0.0.1:5005
 * ```
 * 已经开过时是 `Debugging is already active.` + 同样的地址行。
 * @param output - jcmd 的 stdout + stderr。
 * @returns 解析结果；无法识别时为 undefined。
 */
export function parseJcmdStartOutput(output: string): JdwpAttachResult | undefined {
  if (/Debugging has been started|Debugging is already active/iu.test(output)) {
    const address = /^\s*Address\s*:\s*(\S+)\s*$/mu.exec(output)?.[1]
    const port = socketPortOf(address)
    if (port === undefined) {
      return fail(
        'start-unsupported',
        `JDWP is active but its transport address is not a TCP port (${address ?? 'unknown'}); only the dt_socket transport is supported.`,
      )
    }
    const alreadyActive = /Debugging is already active/iu.test(output)
    return alreadyActive ? { ok: true, port, alreadyActive } : { ok: true, port }
  }
  if (/Could not find jdwp agent/iu.test(output)) {
    return fail(
      'jdwp-not-loaded',
      `The target JVM has no JDWP agent loaded, so it cannot be started on demand. ${JDWP_DYNAMIC_LOAD_HINT}`,
    )
  }
  if (/Unknown diagnostic command/iu.test(output)) {
    return fail(
      'start-unsupported',
      'This JDK does not support `jcmd VM.start_java_debugging`; the preloaded-onjcmd path is not available.',
    )
  }
  if (/no such process/iu.test(output)) {
    return fail('target-not-running', 'The target process does not exist (or already exited).')
  }
  if (/jvm\.dll not loaded by target process|AttachNotSupportedException/iu.test(output)) {
    return fail('not-hotspot', 'The target process is not an attachable HotSpot JVM.')
  }
  if (/Access is denied|拒绝访问/u.test(output)) {
    return fail('permission', 'Attach to the target JVM was denied by the operating system.')
  }
  return undefined
}

/** 从 JDWP 地址里取端口：`127.0.0.1:5005` / `localhost:5005` / 裸 `5005`。 */
function socketPortOf(address: string | undefined): number | undefined {
  if (address === undefined || address === '') return undefined
  const match = /^(?:\[[^\]]*\]|[^:]+):(\d+)$/u.exec(address) ?? /^(\d+)$/u.exec(address)
  const raw = match?.[1]
  if (raw === undefined) return undefined
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined
}

/**
 * 从 java 路径推 jcmd（`java` 是 PATH 里的命令时退回 `jcmd`）。
 * @param java - java 可执行文件。
 * @returns jcmd 可执行文件。
 */
export function jcmdFor(java: string): string {
  const base = path.basename(java).toLowerCase()
  if (base !== 'java' && base !== 'java.exe') return 'jcmd'
  const dir = path.dirname(java)
  if (dir === '.' || dir === '') return 'jcmd'
  return path.join(dir, process.platform === 'win32' ? 'jcmd.exe' : 'jcmd')
}

/**
 * 确保 helper 已编译，返回 class 所在目录。
 * @param host - 核心的通用能力面。
 * @param javac - javac 命令。
 * @returns `{ dir }` 或 `{ error }`（编译失败时带上 javac 输出，便于定位）。
 */
async function ensureCompiled(
  host: DevRuntimeHost,
  javac: string,
): Promise<{ dir: string } | { error: string }> {
  const hash = createHash('sha1').update(SOURCE).digest('hex').slice(0, 12)
  const dir = path.join(os.tmpdir(), 'dsh-devtools-jdwp-attach', hash)
  const source = path.join(dir, 'JdwpAttachTool.java')
  const compiled = path.join(dir, 'JdwpAttachTool.class')
  await fs.mkdir(dir, { recursive: true })

  // 只在内容变了时写（否则每次刷新 mtime 会导致下一轮永远重编译，见 redefine-tool）。
  let existing: string | undefined
  try {
    existing = await fs.readFile(source, 'utf8')
  } catch {
    existing = undefined
  }
  if (existing !== SOURCE) await fs.writeFile(source, SOURCE, 'utf8')

  let needsCompile = true
  try {
    const [sourceStat, classStat] = await Promise.all([fs.stat(source), fs.stat(compiled)])
    needsCompile = sourceStat.mtimeMs > classStat.mtimeMs
  } catch {
    needsCompile = true
  }
  if (!needsCompile) return { dir }
  const result = await runCommand(host, [javac, '--release', '17', '-d', dir, source], dir, 60_000)
  if (result.code !== 0) return { error: tail(result.err || result.out) }
  return { dir }
}

/** 跑一条 jcmd 命令（jcmd 从 java 路径推出来）。 */
async function runJcmd(
  host: DevRuntimeHost,
  java: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ code: number | null; out: string; err: string; timedOut: boolean }> {
  return runCommand(host, [jcmdFor(java), ...args], os.tmpdir(), timeoutMs)
}

/**
 * JDWP 已装检测 + 目标可连接性预判（走 jcmd，失败不致命）。
 *
 * 只在有明确结论时返回失败结果：目标不存在 / 非 HotSpot / 权限不足 / 已装 JDWP。
 * jcmd 本身不可用或输出不认识时返回 undefined，交给 helper 继续。
 * @param host - 核心的通用能力面。
 * @param java - java 命令。
 * @param pid - 目标进程。
 * @returns 明确失败时返回结果，否则 undefined。
 */
async function precheckWithJcmd(
  host: DevRuntimeHost,
  java: string,
  pid: number,
): Promise<JdwpAttachResult | undefined> {
  const result = await runJcmd(host, java, [String(pid), 'VM.dynlibs'], 20_000)
  const text = `${result.out}\n${result.err}`
  // jcmd 的输出以 `<pid>:` 开头；没有这个头说明 jcmd 自己都没跑起来（不能怪目标）。
  const ranJcmd = /^\s*\d+:\s*$/mu.test(result.out)
  if (ranJcmd && result.code !== 0 && /no such process|The system cannot find the file specified/iu.test(text)) {
    return fail('target-not-running', `JVM ${String(pid)} does not exist (or already exited).`)
  }
  if (/jvm\.dll not loaded by target process|AttachNotSupportedException/iu.test(text)) {
    return fail('not-hotspot', `Process ${String(pid)} is not an attachable HotSpot JVM: ${tail(text)}`)
  }
  if (/Access is denied|拒绝访问/u.test(text)) {
    return fail('permission', `Attaching to JVM ${String(pid)} was denied by the operating system.`)
  }
  if (jdwpLoadedFromDynlibs(result.out) === true) {
    return fail(
      'already-loaded',
      `JVM ${String(pid)} already has the JDWP agent loaded (launched with -agentlib:jdwp or enabled earlier). ` +
        'Use startPreloadedJdwp() to start its listener and obtain the port, or connect to the existing debug port.',
    )
  }
  return undefined
}

/**
 * 给**运行中的** HotSpot JVM 动态加载 JDWP agent（票 06 的原始设想）。
 *
 * ⚠️ 实测在 JDK 21 上必然失败（`jdwp-no-onattach`，见文件头注释）。保留这个
 * 入口是为了：① 把失败原因稳定地分类出来给 UI/日志；② 未来 JDK 若真的导出
 * `Agent_OnAttach`，这段代码不需要改就能用。
 *
 * 成功时返回 JDWP 实际监听的端口；失败时 `code` 是稳定的失败分类。
 * @param host - 核心的通用能力面。
 * @param java - 目标应用使用的 java（helper 也用它跑）。
 * @param javac - 编译 helper 的 javac（完整 JDK）。
 * @param pid - 目标 JVM 进程号。
 * @param port - 期望的 JDWP 端口（回环）。
 * @returns 结果；`ok: false` 时 `code` / `error` 说明原因。
 */
export async function attachJdwp(
  host: DevRuntimeHost,
  java: string,
  javac: string,
  pid: number,
  port: number,
): Promise<JdwpAttachResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return fail('invalid-input', `The target pid must be a positive integer, got ${String(pid)}.`)
  }
  let options: string
  try {
    options = jdwpAttachOptions(port)
  } catch (cause) {
    return fail('invalid-input', String(cause instanceof Error ? cause.message : cause))
  }

  const precheck = await precheckWithJcmd(host, java, pid)
  if (precheck !== undefined) return precheck

  const compiled = await ensureCompiled(host, javac)
  if ('error' in compiled) {
    return fail(
      'tool-compile-failed',
      `Could not compile the JDWP attach helper with javac (${javac}). Point the dev toolchain at a full JDK 17+ instead. javac said: ${compiled.error}`,
    )
  }
  const dir = compiled.dir

  const result = await runCommand(
    host,
    [java, '-cp', dir, 'JdwpAttachTool', String(pid), String(port), options],
    dir,
    60_000,
  )
  const parsed = parseAttachOutput(result.out)
  if (parsed !== undefined) return parsed
  const classified = classifyHelperStderr(`${result.out}\n${result.err}`)
  if (classified !== undefined) return classified
  return fail(
    'helper-failed',
    `The JDWP attach helper failed (${result.timedOut ? 'timed out' : `exit ${String(result.code)}`}): ${tail(result.err || result.out)}`,
  )
}

/**
 * 对**启动时预装了 JDWP（`onjcmd=y`）**的 JVM 惰性启动调试监听，返回端口。
 *
 * 这是 JDK 21 上唯一可用的"按需开启 JDWP"形态：JVM 启动参数里带
 * `-agentlib:jdwp=...,server=y,suspend=n,address=127.0.0.1:<port>,onjcmd=y`（此时
 * 不监听端口、不暂停应用），需要时执行 `jcmd <pid> VM.start_java_debugging`，
 * JDWP 才在启动参数里定好的端口上开始监听。
 *
 * 注意：
 * - 端口由**启动参数**决定，`expectedPort` 只用于结果校验（不一致时仍返回实际端口）；
 * - 一旦启动不可撤销（agent 不可卸载，端口直到 JVM 退出都在）；
 * - 重复调用是幂等的（jcmd 输出 `Debugging is already active.`，`alreadyActive` 为 true）。
 * @param host - 核心的通用能力面。
 * @param java - 目标应用使用的 java（用来推 jcmd）。
 * @param pid - 目标 JVM 进程号。
 * @param expectedPort - 期望端口（启动参数里的地址）；不匹配时以实际端口返回。
 * @returns 结果；成功时 `port` 为**实际**监听端口。
 */
export async function startPreloadedJdwp(
  host: DevRuntimeHost,
  java: string,
  pid: number,
  expectedPort?: number,
): Promise<JdwpAttachResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return fail('invalid-input', `The target pid must be a positive integer, got ${String(pid)}.`)
  }
  const result = await runJcmd(host, java, [String(pid), 'VM.start_java_debugging'], 30_000)
  const text = `${result.out}\n${result.err}`
  const parsed = parseJcmdStartOutput(text)
  if (parsed !== undefined) {
    if (parsed.ok && parsed.port !== undefined && expectedPort !== undefined && parsed.port !== expectedPort) {
      return {
        ok: true,
        port: parsed.port,
        ...(parsed.alreadyActive === true ? { alreadyActive: true } : {}),
      }
    }
    return parsed
  }
  if (result.code === null || /Cannot run program|not recognized as an internal|No such file/iu.test(text)) {
    return fail(
      'jcmd-unavailable',
      `Could not run ${jcmdFor(java)}. A full JDK (not a JRE) is needed for the preloaded-JDWP path.`,
    )
  }
  return fail(
    'start-failed',
    `VM.start_java_debugging failed (${result.timedOut ? 'timed out' : `exit ${String(result.code)}`}): ${tail(text)}`,
  )
}
