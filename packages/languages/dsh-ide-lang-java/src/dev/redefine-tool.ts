/**
 * **Java dev loop：JDI 热替换工具**（票 13b 从 core 整体迁入。
 * 单文件 Java，JDK 自带 JDI，零第三方依赖）。
 *
 * ## 为什么不是 java-debug / jdtls
 *
 * `java-debug` 是 EPL、要拖整个 Eclipse JDT（~200MB）；而"改方法体 → 立即
 * 生效"这件事 JDK 的 JDI 本身就能做：`VirtualMachine.redefineClasses`。
 * 一个单文件工具足够，宿主用 `javac` 首次编译，之后直接跑 class。
 *
 * ## 能力边界
 *
 * - 原生 JDK：只能改**方法体**；加/删字段、方法、改签名会抛
 *   `UnsupportedOperationException`，调用方据此回退 DevTools 重启；
 * - JBR（`-XX:+AllowEnhancedClassRedefinition`）：可以加/删方法、字段，
 *   同一个工具，不需要改代码；
 * - 不刷新 Spring 容器：新 Bean / 注解变化仍然要靠 DevTools 重启。
 *
 * ## 票 04：失败必须分类（D11）
 *
 * 以前所有失败都只落成一句 `FAIL …`（或者 helper 崩了只剩 stderr 尾巴），
 * `DevSession` 一律当成"结构变化"去重启 —— 真机上「编译 `yudao-module-dzprint`、
 * 跑的却是 `yudao-server`」这种模块错配于是被静默升级成整进程重启。现在 helper
 * 输出带稳定分类头，TS 侧翻译成显式 code：
 *
 * | 分类 | 什么意思 |
 * |---|---|
 * | `jdwp-unreachable` | 连不上 JVM 的 JDWP 端口（监听没了 / 端口不对） |
 * | `class-not-loaded` | 编译出的类没有被运行中的 JVM 加载 |
 * | `module-mismatch` | 编译的模块压根不在运行实例的 classpath 上 |
 * | `vm-rejected` | VM 拒绝变更（加/删方法、改签名等结构变化） |
 * | `helper-failed` | helper 自身没正常结束（javac 失败 / 异常退出 / 输出不认识） |
 *
 * ## 为什么传 `name=path`
 *
 * 从 `.class` 路径反推类名要猜 `target/classes` 之后的相对路径，还要处理
 * 内部类 `$`。宿主本来就知道模块的 classes 目录，直接传准确名字更稳。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { DevRuntimeHost } from '../contracts.js'
import { runCommand } from './commands.js'

/** 一个要替换的类。 */
export interface ClassFile {
  /** 二进制类名（`com.foo.Bar` / `com.foo.Bar$Inner`）。 */
  readonly name: string
  /** `.class` 绝对路径。 */
  readonly file: string
}

/** 一次热替换失败的稳定分类（票 04）。 */
export type RedefineFailureCode =
  | 'jdwp-unreachable'
  | 'class-not-loaded'
  | 'module-mismatch'
  | 'vm-rejected'
  | 'helper-failed'

/** 一次热替换失败的分类结果。 */
export interface RedefineFailure {
  readonly code: RedefineFailureCode
  /** 给人看的原因（直接进 warning / 拒绝文案）。 */
  readonly error: string
}

/**
 * 分类需要的运行实例事实（票 04）。
 *
 * 只用来判断「编译出来的类到底在不在运行实例的 classpath 上」——这是真机
 * 「编译 A 模块、跑 B 模块」错配的判据，所以必须带上运行实例的 boot 模块。
 */
export interface RedefineContext {
  /** 本次编译的模块（工作区相对；根模块空串）。 */
  readonly module: string
  /** 本次编译模块的 `target/classes`（绝对）。 */
  readonly classesDir: string
  /** 运行实例的 classpath（计划里的 entries，可能是目录也可能是 jar）。 */
  readonly classpathEntries: readonly string[]
  /** 运行实例的 boot 模块（工作区相对；可读原因用）。 */
  readonly runningModule: string
}

/** 一次热替换的结果。 */
export interface RedefineResult {
  readonly ok: boolean
  readonly count: number
  readonly skipped: readonly string[]
  /** 失败分类（票 04；`ok: false` 时有）。 */
  readonly code?: RedefineFailureCode
  /** 失败原因（已分类、可读）。 */
  readonly error?: string
}

/** 单文件工具源码。 */
const SOURCE = String.raw`import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import java.nio.file.*;
import java.util.*;

public final class RedefineTool {
  public static void main(String[] args) throws Exception {
    if (args.length < 1) {
      System.out.println("FAIL usage: RedefineTool <port> [name=file ...]");
      System.exit(2);
    }
    int port;
    try {
      port = Integer.parseInt(args[0]);
    } catch (NumberFormatException e) {
      System.out.println("FAIL usage: bad port");
      System.exit(2);
      return;
    }

    AttachingConnector socket = null;
    for (AttachingConnector connector : Bootstrap.virtualMachineManager().attachingConnectors()) {
      if (connector.name().equals("com.sun.jdi.SocketAttach")) {
        socket = connector;
        break;
      }
    }
    if (socket == null) {
      System.out.println("FAIL attach: no SocketAttach connector");
      System.exit(2);
      return;
    }

    Map<String, Connector.Argument> arguments = socket.defaultArguments();
    arguments.get("hostname").setValue("127.0.0.1");
    arguments.get("port").setValue(String.valueOf(port));
    if (arguments.containsKey("timeout")) arguments.get("timeout").setValue("5000");

    VirtualMachine vm;
    try {
      vm = socket.attach(arguments);
    } catch (Exception e) {
      System.out.println("FAIL attach: " + e.getMessage());
      System.exit(2);
      return;
    }

    List<String> names = new ArrayList<String>();
    List<byte[]> bytecodes = new ArrayList<byte[]>();
    List<String> skipped = new ArrayList<String>();
    /*
     * ★ 票 04 真机根因修复：类列表可能几百条（一次保存重编译整个模块时，真机
     *   观察到 453 个 .class），每条都是「类名=绝对路径」。直接摊在命令行上会
     *   超过 Windows CreateProcess 的 32767 字符上限，spawn 直接 ENAMETOOLONG
     *   —— 旧代码把它当成"结构变化"去整进程重启。所以第一条参数支持 @列表文件：
     *   这里自己读文件（不依赖 java launcher 的 @argfile 版本差异）。
     */
    List<String> entries = new ArrayList<String>();
    for (int i = 1; i < args.length; i++) {
      String arg = args[i];
      if (!arg.startsWith("@")) {
        entries.add(arg);
        continue;
      }
      Path listFile = Paths.get(arg.substring(1));
      if (!Files.isRegularFile(listFile)) {
        System.out.println("FAIL usage: class list file not found: " + arg.substring(1));
        System.exit(2);
        return;
      }
      for (String line : Files.readAllLines(listFile)) {
        if (!line.trim().isEmpty()) entries.add(line);
      }
    }
    for (String entry : entries) {
      int eq = entry.indexOf('=');
      if (eq <= 0) continue;
      String name = entry.substring(0, eq);
      Path file = Paths.get(entry.substring(eq + 1));
      if (!Files.isRegularFile(file)) {
        skipped.add(name + " (missing class file)");
        continue;
      }
      names.add(name);
      bytecodes.add(Files.readAllBytes(file));
    }

    if (names.isEmpty()) {
      System.out.println("OK 0");
      for (String name : skipped) System.out.println("SKIP " + name);
      vm.dispose();
      return;
    }

    /*
     * ★ 用 Map 重载，不用 List<ClassDefinition>：
     *   JDK 21 把 List 版删了（只剩 Map），而 Map 版从 JDK 17 就有 —— helper
     *   本来就是 --release 17 编译，所以 Map 是跨版本唯一安全的选择。
     */
    try {
      Map<ReferenceType, byte[]> definitions = new HashMap<ReferenceType, byte[]>();
      for (int i = 0; i < names.size(); i++) {
        List<ReferenceType> types = vm.classesByName(names.get(i));
        if (types.isEmpty()) {
          skipped.add(names.get(i) + " (not loaded)");
          continue;
        }
        definitions.put(types.get(0), bytecodes.get(i));
      }
      if (definitions.isEmpty()) {
        /*
         * 没有任何类被加载：这不是"成功替换了 0 个类"，而是**编译出来的类和运行
         * 实例对不上**（真机上就是「编译 dzprint、跑 yudao-server」那种形状）。
         * 必须失败退出，让 TS 侧分类成 class-not-loaded / module-mismatch。
         */
        System.out.println("FAIL not-loaded: none of the " + names.size() + " changed classes are loaded in the running VM");
        System.exit(2);
        return;
      }
      vm.redefineClasses(definitions);
      System.out.println("OK " + definitions.size());
      for (String name : skipped) System.out.println("SKIP " + name);
    } catch (UnsupportedOperationException e) {
      System.out.println("FAIL vm-rejected: " + e.getMessage());
      System.exit(2);
    } catch (Exception e) {
      // ClassFormatError / InvalidTypeException / VMDisconnectedException……
      // 都当"这次变更被 VM/链路拒绝"，交给 TS 侧分类成 vm-rejected。
      System.out.println("FAIL redefine: " + e);
      System.exit(2);
    } finally {
      vm.dispose();
    }
  }
}
`

/**
 * 确保工具已编译，返回 class 所在目录。
 * @param host - 核心的通用能力面。
 * @param javac - javac 命令。
 * @returns 缓存目录；编译失败返回 undefined。
 */
async function ensureCompiled(host: DevRuntimeHost, javac: string): Promise<string | undefined> {
  const hash = createHash('sha1').update(SOURCE).digest('hex').slice(0, 12)
  const dir = path.join(os.tmpdir(), 'dsh-devtools-jdi', hash)
  const source = path.join(dir, 'RedefineTool.java')
  const compiled = path.join(dir, 'RedefineTool.class')
  await fs.mkdir(dir, { recursive: true })

  // 只在内容变了时写，否则每次调用都会把源文件 mtime 刷新到 class 之后，
  // 下一轮就会永远重编译（一个很隐蔽的自激循环）。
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
  if (!needsCompile) return dir
  const result = await runCommand(host, [javac, '--release', '17', '-d', dir, source], dir, 60_000)
  if (result.code !== 0) return undefined
  return dir
}

/**
 * 两个路径是不是同一个目标（classpath 条目 vs 模块 classes 目录）。
 *
 * 保守比较：都按绝对路径规范化；Windows 大小写不敏感。一边为空直接 false。
 * @param left - 一侧路径。
 * @param right - 另一侧路径。
 * @returns 同一路径时 true。
 */
function samePath(left: string, right: string): boolean {
  if (left === '' || right === '') return false
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * 本次编译的模块 classes 目录在不在运行实例的 classpath 上（**纯函数**）。
 * @param context - 运行实例事实。
 * @returns 在 classpath 上时为 true（拿不到证据时按"在"处理，不误报错配）。
 */
export function moduleOnClasspath(context: Pick<RedefineContext, 'classesDir' | 'classpathEntries'>): boolean {
  if (context.classpathEntries.length === 0) return true
  return context.classpathEntries.some((entry) => samePath(entry, context.classesDir))
}

/**
 * 把 helper 的失败分类翻译成可读的失败（**纯函数**，单测可直接钉住）。
 *
 * @param failCode - helper 输出的 `FAIL <code>:` 里的 code（没有时 undefined）。
 * @param error - helper 给的原因 / stderr 尾巴。
 * @param context - 运行实例事实（判断模块错配用；可选）。
 * @returns 稳定 code + 可读原因。
 */
export function classifyRedefineFailure(
  failCode: string | undefined,
  error: string,
  context?: RedefineContext,
): RedefineFailure {
  const detail = error.trim() === '' ? 'no detail was reported' : error.trim()
  if (failCode === 'attach') {
    return {
      code: 'jdwp-unreachable',
      error:
        `Could not connect to the JVM's JDWP port, so JDI hot reload cannot run: ${detail}. ` +
        'Check that the process is still alive; if needed, turn hot reload off and on again, or rerun this instance.',
    }
  }
  if (failCode === 'not-loaded') {
    const module = context?.module === undefined || context.module === '' ? '(root)' : context.module
    if (context !== undefined && !moduleOnClasspath(context)) {
      const running = context.runningModule === '' ? '(root)' : context.runningModule
      return {
        code: 'module-mismatch',
        error:
          `The compiled module "${module}" is not on the running instance's classpath (this instance runs "${running}"), ` +
          'so the compiled classes will not be loaded. Start from a run configuration that includes this module, or rerun this instance.',
      }
    }
    return {
      code: 'class-not-loaded',
      error:
        `The compiled classes are not loaded in the running JVM yet (${detail}). ` +
        'Save again after these classes are used, or rerun this instance.',
    }
  }
  if (failCode === 'vm-rejected') {
    return {
      code: 'vm-rejected',
      error:
        `The JVM rejected this class change: ${detail}. ` +
        'Adding fields, changing method signatures, or adding/removing methods cannot be replaced in place by JDI; rerun this instance.',
    }
  }
  if (failCode === 'redefine') {
    return {
      code: 'vm-rejected',
      error: `Redefining classes in the VM failed: ${detail}. This change needs a rerun of this instance.`,
    }
  }
  return {
    code: 'helper-failed',
    error: `The JDI hot reload helper did not finish normally: ${detail}. Try again; if it keeps failing, rerun this instance.`,
  }
}

/** 未加载类摘要里最多列几个类名。 */
const UNLOADED_PREVIEW_LIMIT = 3

/**
 * 把「编译出的类还没被 JVM 加载」的清单压成**一行摘要**（**纯函数**）。
 *
 * ★ 真机上一次保存可能有几百个类没加载（用户案例：235 个）。以前把整份
 *   `skipped.join(', ')` 直接塞进 warning，控制台被打成几百字符。稳定 code
 *   （`hot-reload-class-not-loaded`）不变，文案只保留数量 + 前 3 个类名 + 省略号。
 * @param names - 未加载的类名（可能带 helper 输出的 ` (not loaded)` 后缀）。
 * @returns 一行摘要。
 */
export function summarizeUnloadedClasses(names: readonly string[]): string {
  const clean = names
    .map((name) => name.replace(/\s+\(not loaded\)$/u, '').trim())
    .filter((name) => name !== '')
  const count = clean.length
  const noun = count === 1 ? 'class is' : 'classes are'
  const preview = clean.slice(0, UNLOADED_PREVIEW_LIMIT).join(', ')
  const more = count > UNLOADED_PREVIEW_LIMIT ? ', …' : ''
  return `${String(count)} compiled ${noun} not loaded in the running VM yet (${preview}${more}); save again after they are used`
}

/**
 * 把「类名=文件」列表写进 helper 的 `@列表文件`（一行一条）。
 *
 * ★ 票 04 真机根因：一次保存可能重编译整个模块（真机 453 个类），把每条绝对
 *   路径都摊在命令行上会超过 Windows CreateProcess 的 32767 字符上限，
 *   `spawn` 直接 `ENAMETOOLONG` —— 旧代码把它静默升级成"结构变化"去整进程重启。
 *   改成文件后命令行长度与类数无关。
 * @param classes - 要替换的类。
 * @returns 列表文件绝对路径（调用方负责删除）。
 */
async function writeClassList(classes: readonly ClassFile[]): Promise<string> {
  const file = path.join(os.tmpdir(), `dsh-devtools-jdi-classes-${String(process.pid)}-${String(Date.now())}.txt`)
  await fs.writeFile(file, `${classes.map((entry) => `${entry.name}=${entry.file}`).join('\n')}\n`, 'utf8')
  return file
}

/**
 * 对一个运行中的 JVM 做 `redefineClasses`。
 *
 * @param host - 核心的通用能力面。
 * @param java - java 命令。
 * @param javac - javac 命令。
 * @param debugPort - 目标 JVM 的 JDWP 端口。
 * @param classes - 要替换的类。
 * @param context - 运行实例事实（票 04：分类模块错配用；可选）。
 * @returns 结果；`ok: false` 时带稳定分类 code，调用方按新契约（attach 会话拒绝）处理。
 */
export async function redefineClasses(
  host: DevRuntimeHost,
  java: string,
  javac: string,
  debugPort: number,
  classes: readonly ClassFile[],
  context?: RedefineContext,
): Promise<RedefineResult> {
  if (classes.length === 0) return { ok: true, count: 0, skipped: [] }

  const dir = await ensureCompiled(host, javac)
  if (dir === undefined) {
    const failure = classifyRedefineFailure(undefined, 'Could not compile the JDI helper with javac.')
    return { ok: false, count: 0, skipped: [], code: failure.code, error: failure.error }
  }

  /*
   * ★ 类列表走 @文件：命令行只保留 java / -cp / helper / 端口 / @列表，长度与
   *   变化的类数无关（真机上 453 个类的 argv 曾经直接超过 Windows 上限）。
   */
  const classList = await writeClassList(classes)
  let result: Awaited<ReturnType<typeof runCommand>>
  try {
    result = await runCommand(
      host,
      [java, '-cp', dir, 'RedefineTool', String(debugPort), `@${classList}`],
      dir,
      60_000,
    )
  } finally {
    await fs.rm(classList, { force: true }).catch(() => undefined)
  }
  const output = `${result.out}\n${result.err}`
  const okMatch = /^OK\s+(\d+)\s*$/mu.exec(result.out)
  if (result.code === 0 && okMatch !== null) {
    const skipped = [...result.out.matchAll(/^SKIP\s+(.+)$/gmu)].map((match) => match[1] ?? '').filter((name) => name !== '')
    return { ok: true, count: Number(okMatch[1] ?? 0), skipped }
  }
  // helper 的失败头是 `FAIL <code>: <原因>`；没有头的（异常栈 / spawn 失败）一律 helper-failed。
  const failMatch = /^FAIL\s+([a-z-]+):\s*([\s\S]*)$/mu.exec(result.out)
  const failure = classifyRedefineFailure(
    failMatch?.[1],
    (failMatch?.[2] ?? '').trim() === '' ? tail(output) : (failMatch?.[2] ?? ''),
    context,
  )
  return { ok: false, count: 0, skipped: [], code: failure.code, error: failure.error }
}

/** 输出尾部。 */
function tail(text: string, max = 600): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max)
}

/** 从 java 路径推 javac（`java` 是 PATH 里的命令时退回 `javac`）。 */
export function javacFor(java: string): string {
  const base = path.basename(java).toLowerCase()
  if (base !== 'java' && base !== 'java.exe') return 'javac'
  const dir = path.dirname(java)
  if (dir === '.' || dir === '') return 'javac'
  return path.join(dir, process.platform === 'win32' ? 'javac.exe' : 'javac')
}
