/**
 * 长驻 JDI 调试桥（单文件 Java，JDK 自带 JDI，零第三方依赖）。
 *
 * 和 `dev/redefine-tool.ts` 不是一个东西：
 * - redefine 是一次性 `redefineClasses`；
 * - 这个进程**常驻**，通过 stdin/stdout 的 TAB 协议接收断点/继续/单步/栈/变量
 *   命令，并把暂停事件推回来。
 *
 * ## 为什么不用 java-debug / DAP
 *
 * `java-debug` 要拖整个 Eclipse JDT（~200MB），而且客户端还得实现 DAP 状态机。
 * 我们只需要一个轻量调试面板 + 编辑器断点，JDK 的 JDI 足够。
 *
 * ## 协议（一行一条，字段用 TAB 分隔，文本一律 Base64）
 *
 * Node → Java:
 *   <id>\tSET\t<class>\t<line>[\t<b64 condition>\t<b64 logMessage>\t<b64 hitCondition>]
 *     （后三个字段可省略；空串 = 未设置。同一位置再次 SET 为原地替换配置并重置命中计数）
 *   <id>\tCLEAR\t<class>\t<line>
 *   <id>\tCLEARALL
 *   <id>\tCONT / PAUSE
 *   <id>\tSTEP\tover|into|out
 *   <id>\tFRAMES
 *   <id>\tVARS\t<frameIndex>
 *   <id>\tEVAL\t<frameIndex>\t<expr>
 *   <id>\tREDEFINE\t<n>\t<b64 name>\t<b64 bytes>...（票 07：共享连接热替换）
 *   <id>\tTHREADS / SELECT\t<threadId> / QUIT
 *
 * Java → Node:
 *   READY
 *   R<id>\tOK / ERROR\t<msg> / FRAME... / VAR... / EVAL... / THREAD...
 *   R<id>\tREDEFINED\t<count> / SKIP\t<b64 name> / DISCONNECTED\t<b64 msg>
 *   R<id>\tEND
 *   E\tPAUSED\t<reason>\t<threadId>
 *   E\tRESUMED
 *   E\tOUTPUT\tlog|error\t<b64 text>
 *   E\tEXIT\t<reason>
 *
 * 所有操作串行：Node 侧一次只发一条命令，发完等 END。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import readline from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { runDevCommand } from '../dev/host.js'

/** 一个断点。 */
export interface JdiBreakpoint {
  readonly className: string
  readonly line: number
}

/** 栈帧。 */
export interface JdiFrame {
  readonly index: number
  readonly className: string
  readonly method: string
  readonly line: number
  readonly sourceName?: string
}

/** 变量。 */
export interface JdiVariable {
  readonly name: string
  readonly type: string
  readonly value: string
}

/** 线程。 */
export interface JdiThread {
  readonly id: string
  readonly name: string
  readonly current: boolean
}

/** 暂停事件。 */
export interface JdiPaused {
  readonly reason: 'breakpoint' | 'step' | 'pause'
  readonly threadId: string
}

/** 桥事件。 */
export type JdiEvent =
  | { readonly kind: 'paused'; readonly paused: JdiPaused }
  | { readonly kind: 'resumed' }
  | {
      readonly kind: 'output'
      readonly output: { readonly category: 'log' | 'error'; readonly text: string }
    }
  | { readonly kind: 'exit'; readonly reason: string }

/** 命令结果。 */
export interface JdiResult {
  readonly ok: boolean
  readonly error?: string
  readonly frames?: readonly JdiFrame[]
  readonly variables?: readonly JdiVariable[]
  readonly evaluation?: { readonly type: string; readonly value: string }
  readonly threads?: readonly JdiThread[]
  /** `REDEFINE` 的结果（票 07）。 */
  readonly redefined?: {
    readonly count: number
    readonly skipped: readonly string[]
    /** 连接中途断了（目标 VM 退出 / helper 进程没了）。 */
    readonly disconnected?: boolean
  }
}

/** 共享连接重定义的一个类（票 07）：二进制类名 + 新字节码。 */
export interface JdiClassDefinition {
  readonly name: string
  readonly bytes: Uint8Array
}

/** 一次共享连接重定义的结果（票 07）。 */
export interface JdiRedefineResult {
  readonly ok: boolean
  readonly count: number
  readonly skipped: readonly string[]
  /**
   * JDWP 连接已断（VM 退出 / helper 进程没了）。
   *
   * ★ 和「VM 拒绝结构变化」是两回事：断连时调用方应**回落独立工具**（动态
   *   attach），而结构变化应回落到容器/整进程重启。调用方不要解析 error 文本。
   */
  readonly disconnected?: boolean
  readonly error?: string
}

const SOURCE = String.raw`import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.Base64;

public final class JdiDebugTool {
  private static VirtualMachine vm;
  private static EventQueue queue;
  private static final Object lock = new Object();
  private static final Map<String, List<BreakpointRequest>> breakpoints = new HashMap<String, List<BreakpointRequest>>();
  private static final Map<String, List<Integer>> pendingLines = new HashMap<String, List<Integer>>();
  private static final Map<String, ClassPrepareRequest> pendingRequests = new HashMap<String, ClassPrepareRequest>();
  private static final Map<Long, StepRequest> stepRequests = new HashMap<Long, StepRequest>();
  private static ThreadReference currentThread;
  private static EventSet currentSet;
  private static volatile boolean alive = true;
  private static PrintWriter out;
  /** 每个 className#line 的条件 / 日志消息配置（null = 未设置）。 */
  private static final Map<String, BreakpointSpec> breakpointSpecs = new HashMap<String, BreakpointSpec>();
  /** 每个 className#line 已命中的次数（1-based；配置替换 / 清除时归零）。 */
  private static final Map<String, Long> hitCounts = new HashMap<String, Long>();
  /** 断点请求 → className#line：命中事件据此找到自己的配置。 */
  private static final Map<BreakpointRequest, String> breakpointKeys =
      new IdentityHashMap<BreakpointRequest, String>();

  private static final class BreakpointSpec {
    final String condition;
    final String logMessage;
    final String hitCondition;

    BreakpointSpec(String condition, String logMessage, String hitCondition) {
      this.condition = condition;
      this.logMessage = logMessage;
      this.hitCondition = hitCondition;
    }
  }

  private static final class HitConditionSpec {
    final String op;
    final long value;

    HitConditionSpec(String op, long value) {
      this.op = op;
      this.value = value;
    }
  }

  private static String b64(String value) {
    return Base64.getEncoder().encodeToString(value.getBytes(StandardCharsets.UTF_8));
  }

  private static String unb64(String value) {
    return new String(Base64.getDecoder().decode(value), StandardCharsets.UTF_8);
  }

  private static void line(String text) {
    synchronized (lock) {
      out.println(text);
      out.flush();
    }
  }

  private static String key(String className, int line) {
    return className + "#" + line;
  }

  private static void answer(String id, String body) {
    line("R" + id + "\t" + body);
  }

  private static void end(String id) {
    line("R" + id + "\tEND");
  }

  private static void fail(String id, String message) {
    answer(id, "ERROR\t" + b64(message));
    end(id);
  }

  /** 桥自己的致命问题：**必须**写 stderr，宿主会把这段尾巴带进日志。 */
  private static void fatal(String message) {
    try {
      System.err.println("FATAL " + message);
      System.err.flush();
    } catch (Throwable ignored) {
      // stderr 也断了就只能放弃。
    }
  }

  public static void main(String[] args) throws Exception {
    out = new PrintWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8), true);
    if (args.length < 1) {
      System.out.println("FAIL usage: JdiDebugTool <port>");
      System.exit(2);
    }
    int port;
    try {
      port = Integer.parseInt(args[0]);
    } catch (NumberFormatException e) {
      System.out.println("FAIL bad port");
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
      System.out.println("FAIL no SocketAttach connector");
      System.exit(2);
      return;
    }

    Map<String, Connector.Argument> arguments = socket.defaultArguments();
    arguments.get("hostname").setValue("127.0.0.1");
    arguments.get("port").setValue(String.valueOf(port));
    if (arguments.containsKey("timeout")) arguments.get("timeout").setValue("5000");
    /*
     * ★★ 在工具**内部**重试连接，而不是让宿主再起一个新工具重试。
     *
     * JDWP 在调试器**断开**时会 resume 目标 VM；而"外部重试"意味着第一次
     * attach 失败、进程退出 —— 如果那次其实已经握手成功一半，目标就会被 resume，
     * 等第二次真正连上时 main 早跑完了（启动类断点永远不命中）。实测就是这么
     * "有时停、有时不停"的。
     *
     * 连接被拒（Connection refused）没有任何副作用，重试是安全的；这也是唯一能
     * 保证"第一次连接就发生在 JVM 还停着的时候"的做法。
     */
    Exception last = null;
    for (int attempt = 0; attempt < 80; attempt++) {
      try {
        vm = socket.attach(arguments);
        last = null;
        break;
      } catch (Exception e) {
        last = e;
        try {
          Thread.sleep(250);
        } catch (InterruptedException ignored) {
          break;
        }
      }
    }
    if (vm == null) {
      System.out.println("FAIL attach: " + (last == null ? "unknown" : last.getMessage()));
      System.exit(2);
      return;
    }
    vm.setDebugTraceMode(VirtualMachine.TRACE_NONE);
    queue = vm.eventQueue();

    Thread eventThread = new Thread(new Runnable() {
      public void run() {
        eventLoop();
      }
    }, "dsh-jdi-events");
    eventThread.setDaemon(true);
    eventThread.start();

    line("READY");

    /*
     * ★★ 命令通道（stdin）断掉时**不能**默默 vm.dispose()。
     *
     * JDWP 的语义是「调试器断开 → 目标 VM 恢复运行」。宿主这一端的 stdin 一旦
     * 断掉（宿主重启、管道被关、桥被外部杀掉），原来收尾的 vm.dispose() 会把
     * 正停在断点上的应用直接放跑：用户点一下「跳过」，应用一路跑完，控制台只剩
     * transport error 202: recv error: Connection reset by peer /
     * JDWP Transport dt_socket failed to initialize, VM_DEAD(112) —— 现场看起来
     * 就是「调试器莫名结束、报错了」（真机事故）。
     *
     * 现在改成：把原因写进 stderr（宿主会带进日志），并把 VM **停住** —— 应用
     * 不会自己往下跑；宿主下一次发命令会拿到「通道已关闭」，界面据此说明原因。
     */
    boolean quit = false;
    try {
      BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
      String raw;
      while ((raw = input.readLine()) != null) {
        if (raw.isEmpty()) continue;
        String[] parts = raw.split("\t", -1);
        if (parts.length < 2) continue;
        String id = parts[0];
        String command = parts[1];
        try {
          if (command.equals("QUIT")) {
            answer(id, "OK");
            end(id);
            quit = true;
            alive = false;
            try { vm.dispose(); } catch (Exception ignored) {}
            return;
          }
          handle(id, command, parts);
        } catch (Throwable e) {
          // 命令级错误回给宿主就行，绝不能让一个 Error 杀掉整个桥（杀掉=放跑应用）。
          fail(id, e.getClass().getSimpleName() + ": " + e.getMessage());
        }
      }
      fatal("command channel closed by the host (stdin ended)");
    } catch (Throwable e) {
      fatal("command channel: " + e);
    }
    alive = false;
    if (!quit) {
      /*
       * 停住 VM 等宿主收尸：进程一旦退出，socket 一断，JDWP 就会把 VM 放跑。
       * 宿主收到下一条命令失败后会提示「调试桥失去命令通道」，用户可以自己
       * 决定停掉实例；60s 都没人来收，我们就自己退（避免变成孤儿进程）。
       */
      try { vm.suspend(); } catch (Throwable ignored) {}
      for (int i = 0; i < 600; i++) {
        try { Thread.sleep(100); } catch (InterruptedException ignored) { break; }
      }
    }
    try { vm.dispose(); } catch (Exception ignored) {}
  }

  private static void handle(String id, String command, String[] parts) throws Exception {
    if (command.equals("SET")) {
      String className = unb64(parts[2]);
      int line = Integer.parseInt(parts[3]);
      String condition = parts.length > 4 ? unb64(parts[4]) : "";
      String logMessage = parts.length > 5 ? unb64(parts[5]) : "";
      String hitCondition = parts.length > 6 ? unb64(parts[6]) : "";
      setBreakpoint(id, className, line, condition, logMessage, hitCondition);
      return;
    }
    if (command.equals("CLEAR")) {
      String className = unb64(parts[2]);
      int line = Integer.parseInt(parts[3]);
      clearBreakpoint(id, className, line);
      return;
    }
    if (command.equals("CLEARALL")) {
      clearAll(id);
      return;
    }
    if (command.equals("CONT")) {
      EventSet set;
      synchronized (lock) {
        currentThread = null;
        set = currentSet;
        currentSet = null;
      }
      if (set != null) set.resume(); else vm.resume();
      line("E\tRESUMED");
      answer(id, "OK");
      end(id);
      return;
    }
    if (command.equals("PAUSE")) {
      vm.suspend();
      ThreadReference chosen = chooseThread();
      synchronized (lock) { currentThread = chosen; }
      line("E\tPAUSED\tpause\t" + (chosen == null ? "0" : String.valueOf(chosen.uniqueID())));
      answer(id, "OK");
      end(id);
      return;
    }
    if (command.equals("STEP")) {
      step(id, parts[2]);
      return;
    }
    if (command.equals("FRAMES")) {
      frames(id);
      return;
    }
    if (command.equals("VARS")) {
      variables(id, Integer.parseInt(parts[2]));
      return;
    }
    if (command.equals("EVAL")) {
      evaluate(id, Integer.parseInt(parts[2]), unb64(parts[3]));
      return;
    }
    if (command.equals("REDEFINE")) {
      redefine(id, parts);
      return;
    }
    if (command.equals("THREADS")) {
      threads(id);
      return;
    }
    if (command.equals("SELECT")) {
      select(id, Long.parseLong(parts[2]));
      return;
    }
    fail(id, "unknown command: " + command);
  }

  /*
   * 票 07：复用**这条已经建立**的 JDWP 连接做热替换。
   *
   * 背景：JDWP 同一时刻只接受一个连接；调试会话 attach 之后，另一条独立
   * JDI 工具（RedefineTool 的 SocketAttach）会 Connection refused。所以调试
   * 期间的热替换必须走这里 —— 用已经持有的 vm，而不是再连一次。
   *
   * 用 Map<ReferenceType, byte[]> 重载：JDK 21 删掉了 List<ClassDefinition>
   * 版本，Map 版从 JDK 17 就有（helper 用 --release 17 编译）。
   */
  private static void redefine(String id, String[] parts) {
    int count = Integer.parseInt(parts[2]);
    Map<ReferenceType, byte[]> definitions = new HashMap<ReferenceType, byte[]>();
    List<String> skipped = new ArrayList<String>();
    for (int i = 0; i < count; i++) {
      String name = unb64(parts[3 + i * 2]);
      byte[] bytes = Base64.getDecoder().decode(parts[4 + i * 2]);
      List<ReferenceType> types = vm.classesByName(name);
      if (types.isEmpty()) {
        skipped.add(name);
        continue;
      }
      /*
       * 同一个类名可能对应多个 ReferenceType（不同 ClassLoader 各加载一份）；
       * 给每一份都换 —— 只换 types.get(0) 可能换错副本（和断点那边同一个坑）。
       */
      for (ReferenceType type : types) definitions.put(type, bytes);
    }
    try {
      vm.redefineClasses(definitions);
      answer(id, "REDEFINED\t" + definitions.size());
      for (String name : skipped) answer(id, "SKIP\t" + b64(name));
      end(id);
    } catch (VMDisconnectedException e) {
      // 明确区分「连接没了」和「VM 拒绝结构变化」：前者要回落独立连接。
      answer(id, "DISCONNECTED\t" + b64("target VM disconnected"));
      end(id);
    }
  }

  private static void eventLoop() {
    while (alive) {
      try {
        EventSet events = queue.remove();
        boolean suspend = false;
        boolean startupHeld = false;
        for (Event event : events) {
          if (event instanceof VMDeathEvent || event instanceof VMDisconnectEvent) {
            alive = false;
            line("E\tEXIT\t" + b64("target VM exited"));
            try { vm.dispose(); } catch (Exception ignored) {}
            return;
          }
          if (event instanceof VMStartEvent) {
            /*
             * SocketAttach 到 suspend=y 的目标时，JDI 会送来 VMStartEvent。
             * 以前循环末尾无条件 events.resume() 会在宿主装断点之前就把启动挂起
             * 放掉，main 直接跑完 —— 断点明明 installed=1，却永远不命中。
             * 启动事件集必须保留到宿主明确发 CONT（装完断点后）再放行。
             */
            startupHeld = true;
            continue;
          }
          if (event instanceof ClassPrepareEvent) {
            ClassPrepareEvent prepare = (ClassPrepareEvent) event;
            applyPending(prepare.referenceType());
            continue;
          }
          if (event instanceof BreakpointEvent) {
            BreakpointEvent bp = (BreakpointEvent) event;
            if (!shouldPauseAtBreakpoint(bp)) {
              // 条件为 false 或日志点：不暂停，交给循环末尾的 events.resume() 放行。
              continue;
            }
            synchronized (lock) {
              currentThread = bp.thread();
              currentSet = events;
            }
            ensureSuspended(bp.thread());
            line("E\tPAUSED\tbreakpoint\t" + bp.thread().uniqueID());
            suspend = true;
            break;
          }
          if (event instanceof StepEvent) {
            StepEvent step = (StepEvent) event;
            StepRequest request = stepRequests.remove(step.thread().uniqueID());
            if (request != null) {
              try { vm.eventRequestManager().deleteEventRequest(request); } catch (Exception ignored) {}
            }
            synchronized (lock) {
              currentThread = step.thread();
              currentSet = events;
            }
            ensureSuspended(step.thread());
            line("E\tPAUSED\tstep\t" + step.thread().uniqueID());
            suspend = true;
            break;
          }
        }
        if (startupHeld) {
          synchronized (lock) {
            if (currentSet == null) currentSet = events;
          }
          continue;
        }
        if (!suspend) events.resume();
      } catch (VMDisconnectedException e) {
        alive = false;
        line("E\tEXIT\t" + b64("target VM disconnected"));
        return;
      } catch (InterruptedException e) {
        return;
      } catch (Exception e) {
        if (alive) line("E\tEXIT\t" + b64("event loop: " + e.getMessage()));
        return;
      }
    }
  }

  private static void setBreakpoint(
      String id, String className, int lineNumber, String condition, String logMessage, String hitCondition) {
    String specKey = key(className, lineNumber);
    String normalizedLogMessage = logTemplateOrNull(logMessage);
    // 模板结构（未闭合的 { / 空的 {}）在安装时就报可读错误，不留到命中才炸。
    if (normalizedLogMessage != null) {
      try {
        validateLogTemplate(normalizedLogMessage);
      } catch (IllegalArgumentException e) {
        fail(id, "set breakpoint " + className + ":" + lineNumber + " failed: " + e.getMessage());
        return;
      }
    }
    String normalizedHitCondition = trimToNull(hitCondition);
    // 次数表达式在安装时解析；不识别的写法直接拒绝，不留到命中时才让用户困惑。
    if (normalizedHitCondition != null) {
      try {
        parseHitCondition(normalizedHitCondition);
      } catch (IllegalArgumentException e) {
        fail(id, "set breakpoint " + className + ":" + lineNumber + " failed: " + e.getMessage());
        return;
      }
    }
    // 配置先落表：后续任何安装 / pending 路径都以它为准（同一行再次 SET = 原地替换）。
    breakpointSpecs.put(
        specKey,
        new BreakpointSpec(trimToNull(condition), normalizedLogMessage, normalizedHitCondition));
    hitCounts.remove(specKey);
    List<ReferenceType> types = vm.classesByName(className);
    if (types.isEmpty()) {
      List<Integer> lines = pendingLines.get(className);
      if (lines == null) lines = new ArrayList<Integer>();
      if (!lines.contains(lineNumber)) lines.add(lineNumber);
      pendingLines.put(className, lines);
      if (!pendingRequests.containsKey(className)) {
        ClassPrepareRequest request = vm.eventRequestManager().createClassPrepareRequest();
        request.addClassFilter(className);
        request.setEnabled(true);
        pendingRequests.put(className, request);
      }
      /*
       * ★ 注册完 pending 之后**必须再查一次**：主类这类"启动瞬间就被 prepare"的
       *   类，很可能正好落在这几毫秒里 —— 那次 ClassPrepareEvent 我们永远收不到
       *   （过滤器是事件发生前才生效的），断点就永远不命中，而命令还回了 OK。
       *   这就是"有时停、有时不停"的根因之一。
       */
      List<ReferenceType> late = vm.classesByName(className);
      if (!late.isEmpty()) {
        // 原地替换：旧条件的请求必须先撤掉，不能留下两个同位置的断点。
        removeRequests(specKey);
        int installedLate = 0;
        String lastLateError = null;
        for (ReferenceType type : late) {
          try {
            applyBreakpoint(className, type, lineNumber);
            installedLate += 1;
          } catch (Exception e) {
            lastLateError = e.getMessage();
          }
        }
        ClassPrepareRequest request = pendingRequests.remove(className);
        if (request != null) {
          try { vm.eventRequestManager().deleteEventRequest(request); } catch (Exception ignored) {}
        }
        pendingLines.remove(className);
        System.out.println("INFO SET " + className + ":" + lineNumber + " raced-live installed=" + installedLate);
        if (installedLate > 0) {
          answer(id, "OK\tlive");
          end(id);
          return;
        }
        if (lastLateError != null) {
          fail(id, "set breakpoint " + className + ":" + lineNumber + " failed: " + lastLateError);
          return;
        }
      }
      System.out.println("INFO SET " + className + ":" + lineNumber + " pending");
      answer(id, "OK\tpending");
      end(id);
      return;
    }
    /*
     * ★★ 同一个类名可能对应**多个 ReferenceType**（不同 ClassLoader 各加载了一份：
     *    target/classes 一份、依赖 jar 里一份、devtools restart loader 一份…）。
     *    原来只给 types.get(0) 下断点 —— 只要那份不是真正在跑的那一份，
     *    断点就永远不会命中，而 JDI 照样返回 OK（"装上了"，但装错了副本）。
     *    这类"有时停、有时不停"就是这么来的，所以这里**给每一份都下**。
     */
    int installed = 0;
    String lastError = null;
    // 原地替换：先撤掉这一行旧的请求，再用新配置装一遍。
    removeRequests(specKey);
    for (ReferenceType type : types) {
      try {
        applyBreakpoint(className, type, lineNumber);
        installed += 1;
      } catch (Exception e) {
        lastError = e.getMessage();
      }
    }
    System.out.println(
      "INFO SET " + className + ":" + lineNumber + " types=" + types.size() + " installed=" + installed +
        (lastError == null ? "" : " lastError=" + lastError));
    if (installed == 0) {
      fail(id, "set breakpoint " + className + ":" + lineNumber + " failed: " +
        (lastError == null ? "no matching type" : lastError));
      return;
    }
    answer(id, "OK\tlive");
    end(id);
  }

  private static void applyBreakpoint(String className, ReferenceType type, int lineNumber) throws Exception {
    List<Location> locations = type.locationsOfLine(lineNumber);
    if (locations.isEmpty()) throw new IllegalArgumentException("no executable code at line " + lineNumber);
    String specKey = key(className, lineNumber);
    List<BreakpointRequest> requests = breakpoints.get(specKey);
    if (requests == null) requests = new ArrayList<BreakpointRequest>();
    for (Location location : locations) {
      BreakpointRequest request = vm.eventRequestManager().createBreakpointRequest(location);
      request.setEnabled(true);
      requests.add(request);
      breakpointKeys.put(request, specKey);
    }
    breakpoints.put(specKey, requests);
  }

  /** 撤掉某行已安装的请求（保留配置表；替换 / 清除时调用）。 */
  private static void removeRequests(String specKey) {
    List<BreakpointRequest> requests = breakpoints.remove(specKey);
    if (requests == null) return;
    for (BreakpointRequest request : requests) {
      breakpointKeys.remove(request);
      try { vm.eventRequestManager().deleteEventRequest(request); } catch (Exception ignored) {}
    }
  }

  private static void applyPending(ReferenceType type) {
    String className = type.name();
    List<Integer> lines = pendingLines.remove(className);
    if (lines == null) return;
    ClassPrepareRequest request = pendingRequests.remove(className);
    if (request != null) {
      try { vm.eventRequestManager().deleteEventRequest(request); } catch (Exception ignored) {}
    }
    for (Integer lineNumber : lines) {
      try {
        applyBreakpoint(className, type, lineNumber.intValue());
      } catch (Exception ignored) {
        // 行号不可执行时保持静默；UI 侧断点仍在，等用户调整。
      }
    }
  }

  private static void clearBreakpoint(String id, String className, int lineNumber) {
    String key = key(className, lineNumber);
    removeRequests(key);
    breakpointSpecs.remove(key);
    hitCounts.remove(key);
    List<Integer> lines = pendingLines.get(className);
    if (lines != null) {
      lines.remove(Integer.valueOf(lineNumber));
      if (lines.isEmpty()) {
        pendingLines.remove(className);
        ClassPrepareRequest request = pendingRequests.remove(className);
        if (request != null) {
          try { vm.eventRequestManager().deleteEventRequest(request); } catch (Exception ignored) {}
        }
      }
    }
    answer(id, "OK");
    end(id);
  }

  private static void clearAll(String id) {
    for (String specKey : new ArrayList<String>(breakpoints.keySet())) removeRequests(specKey);
    breakpointSpecs.clear();
    hitCounts.clear();
    breakpointKeys.clear();
    for (ClassPrepareRequest request : pendingRequests.values()) {
      try { vm.eventRequestManager().deleteEventRequest(request); } catch (Exception ignored) {}
    }
    pendingRequests.clear();
    pendingLines.clear();
    answer(id, "OK");
    end(id);
  }

  /**
   * 断点命中时判断是否暂停（而不是自动放行）。
   *
   * - 无条件 / 无日志：普通断点 → 暂停；
   * - 条件求值为 false：自动放行（不暂停）；
   * - 命中次数条件不满足：累计计数后自动放行（不暂停，也不输出日志）；
   * - 条件求值抛错：写一条可读 error 输出并**暂停**（绝不静默误过或误停）；
   * - 日志点（条件满足或无条件）：格式化 logMessage 写 log 输出，自动放行；
   *   模板求值失败也写可读 error 输出，仍自动放行（日志点不暂停）。
   *
   * 这里复用 evaluateExpression（与 EVAL 命令同一套求值器）。条件要求结果为
   * boolean；否则给出 "condition must evaluate to boolean" 的可读错误。
   */
  private static boolean shouldPauseAtBreakpoint(BreakpointEvent bp) {
    String specKey = breakpointKeys.get(bp.request());
    if (specKey == null) {
      try {
        Location location = bp.location();
        specKey = key(location.declaringType().name(), location.lineNumber());
      } catch (Throwable ignored) {
        return true;
      }
    }
    BreakpointSpec spec = breakpointSpecs.get(specKey);
    if (spec == null) return true;
    if (spec.hitCondition != null) {
      long count = hitCounts.getOrDefault(specKey, 0L) + 1L;
      hitCounts.put(specKey, count);
      try {
        if (!hitConditionMatches(spec.hitCondition, count)) return false;
      } catch (IllegalArgumentException e) {
        line("E\tOUTPUT\terror\t" + b64(describe(bp) + " hit condition error: " + e.getMessage()));
        return true;
      }
    }
    if (spec.condition == null && spec.logMessage == null) return true;
    boolean manualSuspend = ensureSuspended(bp.thread());
    boolean pause = true;
    boolean conditionError = false;
    try {
      StackFrame frame;
      try {
        frame = bp.thread().frame(0);
      } catch (Throwable e) {
        String detail = "cannot read frame: " + message(e);
        if (spec.condition == null && spec.logMessage != null) {
          line("E\tOUTPUT\terror\t" + b64(describe(bp) + " log message error: " + detail));
          pause = false;
          return pause;
        }
        line("E\tOUTPUT\terror\t" + b64(describe(bp) + " condition error: " + detail));
        return true;
      }
      if (spec.condition != null) {
        try {
          if (!evaluateCondition(frame, spec.condition)) pause = false;
        } catch (Throwable e) {
          conditionError = true;
          pause = true;
          line("E\tOUTPUT\terror\t" + b64(describe(bp) + " condition error: " + message(e)));
        }
      }
      if (!conditionError && pause && spec.logMessage != null) {
        try {
          line("E\tOUTPUT\tlog\t" + b64(formatLogMessage(frame, spec.logMessage)));
        } catch (Throwable e) {
          line("E\tOUTPUT\terror\t" + b64(describe(bp) + " log message error: " + message(e)));
        }
        pause = false;
      }
      return pause;
    } finally {
      if (!pause && manualSuspend) {
        try { vm.resume(); } catch (Exception ignored) {}
      }
    }
  }

  private static String describe(BreakpointEvent bp) {
    try {
      Location location = bp.location();
      return location.declaringType().name() + ":" + location.lineNumber();
    } catch (Throwable ignored) {
      return "breakpoint";
    }
  }

  private static String message(Throwable error) {
    String text = error.getMessage();
    return text == null || text.isEmpty() ? error.getClass().getSimpleName() : text;
  }

  private static String trimToNull(String value) {
    if (value == null) return null;
    String trimmed = value.trim();
    return trimmed.isEmpty() ? null : trimmed;
  }

  /**
   * 解析命中次数条件：裸整数 N = 第 N 次及以后；或 >= / > / == / = / <= / < / != / %
   * 后跟正整数。只支持次数表达式，不允许方法调用 / 任意代码。
   */
  private static HitConditionSpec parseHitCondition(String raw) {
    String text = raw == null ? "" : raw.trim();
    String op = ">=";
    String number = text;
    String[] prefixes = new String[] {">=", "<=", "==", "!=", ">", "<", "=", "%"};
    for (String prefix : prefixes) {
      if (text.startsWith(prefix)) {
        op = prefix.equals("=") ? "==" : prefix;
        number = text.substring(prefix.length()).trim();
        break;
      }
    }
    String expectation =
        "expected N or >= N, > N, == N, <= N, < N, != N, % N (N is a positive integer)";
    if (number.isEmpty() || !number.matches("[0-9]+")) {
      throw new IllegalArgumentException("invalid hit condition \"" + raw + "\": " + expectation);
    }
    long value;
    try {
      value = Long.parseLong(number);
    } catch (NumberFormatException e) {
      throw new IllegalArgumentException("invalid hit condition \"" + raw + "\": " + expectation);
    }
    if (value <= 0) {
      throw new IllegalArgumentException("invalid hit condition \"" + raw + "\": " + expectation);
    }
    return new HitConditionSpec(op, value);
  }

  private static boolean hitConditionMatches(String raw, long count) {
    HitConditionSpec condition = parseHitCondition(raw);
    switch (condition.op) {
      case ">=": return count >= condition.value;
      case ">": return count > condition.value;
      case "==": return count == condition.value;
      case "<=": return count <= condition.value;
      case "<": return count < condition.value;
      case "!=": return count != condition.value;
      case "%": return count % condition.value == 0L;
      default: throw new IllegalArgumentException("invalid hit condition \"" + raw + "\"");
    }
  }

  /** 日志消息只把**全空白**视为未设置；有效消息原样保留（缩进 / 空格有意义）。 */
  private static String logTemplateOrNull(String value) {
    if (value == null || value.trim().isEmpty()) return null;
    return value;
  }

  private static void step(String id, String mode) {
    ThreadReference thread;
    synchronized (lock) { thread = currentThread; }
    if (thread == null) {
      fail(id, "no suspended thread");
      return;
    }
    /*
     * ★ 再确认一次线程真的停着：currentThread 可能是上一次事件留下的，
     *   而 VM 已经被别的路径 resume 了。对运行中的线程下 StepRequest 不会
     *   产生暂停（请求装上了但线程已经跑过那一行），表现就是"点步进程序直接
     *   跑完"。
     */
    ensureSuspended(thread);
    int depth = StepRequest.STEP_OVER;
    if (mode.equals("into")) depth = StepRequest.STEP_INTO;
    if (mode.equals("out")) depth = StepRequest.STEP_OUT;
    StepRequest request = vm.eventRequestManager().createStepRequest(thread, StepRequest.STEP_LINE, depth);
    request.addClassExclusionFilter("java.*");
    request.addClassExclusionFilter("jdk.*");
    request.addClassExclusionFilter("sun.*");
    request.setEnabled(true);
    stepRequests.put(thread.uniqueID(), request);
    EventSet set;
    synchronized (lock) {
      set = currentSet;
      currentSet = null;
    }
    if (set != null) set.resume(); else vm.resume();
    line("E\tRESUMED");
    answer(id, "OK");
    end(id);
  }

  /**
   * 事件线程是不是**真的**停住了。
   *
   * 断点是我们自己在 ClassPrepare 回调里补上的（suspend=y + 启动类断点走的
   * 就是这条路），那一刻 JDWP 报给调试器的暂停状态可能还没落定 —— 紧接着的
   * FRAMES 会拿到 IncompatibleThreadStateException，界面就变成"paused 但没有
   * 调用栈 / 不高亮行 / 不打开源码"，用户看到的是"没断点住"。
   *
   * 所以这里显式确认一次：没停就 vm.suspend() 把整个 VM 停住。
   */
  private static boolean ensureSuspended(ThreadReference thread) {
    try {
      if (thread.isSuspended()) return false;
      vm.suspend();
      return true;
    } catch (Exception ignored) {
      // 线程已经结束 / VM 已断开：交给后面的命令自己报错。
      return false;
    }
  }

  /**
   * 找一条**真的停着**的线程（拿不到事件线程时的兜底）。
   *
   * 断点若是在 ClassPrepare 回调里补上的（suspend=y + 启动类断点正是这条路径），
   * 事件线程的记录有时会落空 —— 这时直接回 ERROR 的话，界面就是"paused 但没有
   * 调用栈 / 不高亮行 / 不打开源码"，用户看到的是"没断点住"。
   * IDEA 遇到同样情况也是退到"第一条停着的线程"。
   */
  private static ThreadReference suspendedThread() {
    ThreadReference current;
    synchronized (lock) { current = currentThread; }
    try {
      if (current != null && current.isSuspended()) return current;
    } catch (Exception ignored) {
      // 线程已结束：继续找别的
    }
    for (ThreadReference thread : vm.allThreads()) {
      try {
        if (!thread.isSuspended()) continue;
        if (thread.frameCount() == 0) continue;
        synchronized (lock) { currentThread = thread; }
        return thread;
      } catch (Exception ignored) {
        // 换下一条
      }
    }
    return current;
  }

  private static void frames(String id) {
    ThreadReference thread = suspendedThread();
    if (thread == null) {
      fail(id, "not suspended");
      return;
    }
    /*
     * ⚠️ 这里要**重试**：断点是我方在 ClassPrepare 回调里补上的（suspend=y +
     *    启动类断点走的就是这条路），紧接着的 FRAMES 偶尔会撞上
     *    IncompatibleThreadStateException（JDWP 侧的暂停状态还没落定）。
     *    一次失败就返回 ERROR 的话，界面会"paused 但没有调用栈 / 不高亮行 /
     *    不打开源码"，用户看到的就是"没断点住"。
     */
    for (int attempt = 0; attempt < 5; attempt++) {
      try {
        List<String> lines = new ArrayList<String>();
        List<StackFrame> stack = thread.frames();
        int index = 0;
        for (StackFrame frame : stack) {
          if (index >= 100) break;
          Location location = frame.location();
          String source = "";
          try { source = location.sourceName(); } catch (AbsentInformationException ignored) {}
          lines.add("FRAME\t" + index + "\t" + b64(location.declaringType().name()) + "\t"
              + b64(location.method().name()) + "\t" + location.lineNumber() + "\t" + b64(source));
          index++;
        }
        for (String frameLine : lines) answer(id, frameLine);
        end(id);
        return;
      } catch (IncompatibleThreadStateException e) {
        try { vm.suspend(); } catch (Exception ignored) {}
        try {
          Thread.sleep(60);
        } catch (InterruptedException ignored) {
          break;
        }
      } catch (Exception e) {
        fail(id, "frames: " + e.getMessage());
        return;
      }
    }
    fail(id, "thread not suspended");
  }

  private static void variables(String id, int frameIndex) {
    ThreadReference thread = suspendedThread();
    if (thread == null) {
      fail(id, "not suspended");
      return;
    }
    try {
      StackFrame frame = thread.frame(frameIndex);
      List<LocalVariable> locals = frame.visibleVariables();
      for (LocalVariable local : locals) {
        Value value = frame.getValue(local);
        answer(id, "VAR\t" + b64(local.name()) + "\t" + b64(local.typeName()) + "\t" + b64(format(value)));
      }
      end(id);
    } catch (AbsentInformationException e) {
      // 类没带局部变量表（旧的 target/classes，编译时没加 -g / debuglevel=vars）：
      // 这不是错误，只是"这一帧没有变量名可看"。返回空列表，别让面板报红。
      end(id);
    } catch (Exception e) {
      fail(id, "variables: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
    }
  }

  private static void evaluate(String id, int frameIndex, String expression) {
    ThreadReference thread = suspendedThread();
    if (thread == null) {
      fail(id, "not suspended");
      return;
    }
    try {
      StackFrame frame = thread.frame(frameIndex);
      String[] result = evaluateExpression(frame, expression);
      answer(id, "EVAL\t" + b64(result[0]) + "\t" + b64(result[1]));
      end(id);
    } catch (Exception e) {
      fail(id, "evaluate: " + e.getMessage());
    }
  }

  /**
   * 求值入口：在「读值」之上补一层调试常用的布尔 / 比较运算。
   *
   * 支持 || && !、== != < <= > >= 与括号；优先级与 Java 一致
   * （&& 短路）。两侧仍由同一个 evaluatePrimary 读变量 / 字段链 / 下标 / 字面量。
   * 条件断点、日志模板与 EVAL 命令都走这里，不另造第二套求值器。
   */
  private static String[] evaluateExpression(StackFrame frame, String expression) throws Exception {
    String expr = expression.trim();
    if (expr.isEmpty()) throw new IllegalArgumentException("empty expression");
    if (wrappedInParens(expr)) return evaluateExpression(frame, expr.substring(1, expr.length() - 1));
    int at = lastTopLevel(expr, "||");
    if (at >= 0) {
      boolean left = booleanValue(evaluateExpression(frame, expr.substring(0, at)));
      if (left) return new String[] { "boolean", "true" };
      boolean right = booleanValue(evaluateExpression(frame, expr.substring(at + 2)));
      return new String[] { "boolean", String.valueOf(right) };
    }
    at = lastTopLevel(expr, "&&");
    if (at >= 0) {
      boolean left = booleanValue(evaluateExpression(frame, expr.substring(0, at)));
      if (!left) return new String[] { "boolean", "false" };
      boolean right = booleanValue(evaluateExpression(frame, expr.substring(at + 2)));
      return new String[] { "boolean", String.valueOf(right) };
    }
    String[] equality = { "==", "!=", "<=", ">=" };
    for (String op : equality) {
      at = lastTopLevel(expr, op);
      if (at >= 0) return compare(frame, expr, at, op);
    }
    at = lastTopLevel(expr, "<");
    if (at >= 0) return compare(frame, expr, at, "<");
    at = lastTopLevel(expr, ">");
    if (at >= 0) return compare(frame, expr, at, ">");
    if (expr.startsWith("!") && !expr.startsWith("!=")) {
      boolean operand = booleanValue(evaluateExpression(frame, expr.substring(1)));
      return new String[] { "boolean", operand ? "false" : "true" };
    }
    return evaluatePrimary(frame, expr);
  }

  private static boolean booleanValue(String[] operand) {
    if (!operand[0].equals("boolean")) {
      throw new IllegalArgumentException("expected boolean operand, got " + operand[0] + " " + operand[1]);
    }
    return operand[1].equals("true");
  }

  private static String[] compare(StackFrame frame, String expr, int at, String op) throws Exception {
    String[] left = evaluateExpression(frame, expr.substring(0, at));
    String[] right = evaluateExpression(frame, expr.substring(at + op.length()));
    boolean result;
    if (op.equals("==") || op.equals("!=")) {
      result = valuesEqual(left, right);
      if (op.equals("!=")) result = !result;
    } else {
      Double leftNumber = numberOf(left);
      Double rightNumber = numberOf(right);
      if (leftNumber == null || rightNumber == null) {
        throw new IllegalArgumentException(
            "operator " + op + " requires numeric operands, got " + left[0] + " and " + right[0]);
      }
      if (op.equals("<")) result = leftNumber.doubleValue() < rightNumber.doubleValue();
      else if (op.equals("<=")) result = leftNumber.doubleValue() <= rightNumber.doubleValue();
      else if (op.equals(">")) result = leftNumber.doubleValue() > rightNumber.doubleValue();
      else result = leftNumber.doubleValue() >= rightNumber.doubleValue();
    }
    return new String[] { "boolean", String.valueOf(result) };
  }

  private static boolean valuesEqual(String[] left, String[] right) {
    boolean leftNull = left[1].equals("null");
    boolean rightNull = right[1].equals("null");
    if (leftNull || rightNull) return leftNull && rightNull;
    Double leftNumber = numberOf(left);
    Double rightNumber = numberOf(right);
    if (leftNumber != null && rightNumber != null) return leftNumber.doubleValue() == rightNumber.doubleValue();
    return left[0].equals(right[0]) && left[1].equals(right[1]);
  }

  private static Double numberOf(String[] operand) {
    String type = operand[0];
    if (!(type.equals("int") || type.equals("long") || type.equals("short") || type.equals("byte")
        || type.equals("float") || type.equals("double"))) return null;
    try {
      return Double.valueOf(operand[1]);
    } catch (NumberFormatException e) {
      return null;
    }
  }

  /** 在括号 / 方括号 / 字符串字面量之外找最后一个运算符的位置。 */
  private static int lastTopLevel(String expr, String op) {
    int found = -1;
    int depth = 0;
    boolean inString = false;
    boolean escaped = false;
    for (int i = 0; i <= expr.length() - op.length(); i++) {
      char c = expr.charAt(i);
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (c == '\\') { escaped = true; continue; }
        if (c == '"') inString = false;
        continue;
      }
      if (c == '"') { inString = true; continue; }
      if (c == '(' || c == '[') { depth++; continue; }
      if (c == ')' || c == ']') { if (depth > 0) depth--; continue; }
      if (depth != 0) continue;
      if (expr.startsWith(op, i)) {
        if ((op.equals("<") || op.equals(">")) && i + 1 < expr.length() && expr.charAt(i + 1) == '=') continue;
        if (op.equals("!") && i + 1 < expr.length() && expr.charAt(i + 1) == '=') continue;
        found = i;
        i += op.length() - 1;
      }
    }
    return found;
  }

  private static boolean wrappedInParens(String expr) {
    if (!expr.startsWith("(") || !expr.endsWith(")")) return false;
    int depth = 0;
    boolean inString = false;
    boolean escaped = false;
    for (int i = 0; i < expr.length(); i++) {
      char c = expr.charAt(i);
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (c == '\\') { escaped = true; continue; }
        if (c == '"') inString = false;
        continue;
      }
      if (c == '"') { inString = true; continue; }
      if (c == '(') depth++;
      else if (c == ')') {
        depth--;
        if (depth == 0) return i == expr.length() - 1;
      }
    }
    return false;
  }

  /** 条件断点：结果必须是 boolean，否则给出可读错误（调用方会把它写到输出并暂停）。 */
  private static boolean evaluateCondition(StackFrame frame, String condition) throws Exception {
    String[] result = evaluateExpression(frame, condition);
    if (!result[0].equals("boolean")) {
      throw new IllegalArgumentException(
          "condition must evaluate to boolean, got " + result[0] + " " + result[1]);
    }
    return result[1].equals("true");
  }

  /**
   * 日志点消息格式化：{表达式} 求值后替换（{{ / }} 表示字面花括号）。
   *
   * 没有任何占位符时按字面文本输出。求值失败抛可读异常，由调用方写成 error 输出。
   */
  private static String formatLogMessage(StackFrame frame, String template) throws Exception {
    StringBuilder builder = new StringBuilder();
    int i = 0;
    while (i < template.length()) {
      char c = template.charAt(i);
      if (c == '{') {
        if (i + 1 < template.length() && template.charAt(i + 1) == '{') {
          builder.append('{');
          i += 2;
          continue;
        }
        int end = closingBrace(template, i + 1);
        if (end < 0) throw new IllegalArgumentException("unclosed '{' in log message");
        String expr = template.substring(i + 1, end).trim();
        if (expr.isEmpty()) throw new IllegalArgumentException("empty expression in log message");
        String[] result = evaluateExpression(frame, expr);
        builder.append(result[1]);
        i = end + 1;
      } else if (c == '}' && i + 1 < template.length() && template.charAt(i + 1) == '}') {
        builder.append('}');
        i += 2;
      } else {
        builder.append(c);
        i++;
      }
    }
    return builder.toString();
  }

  private static int closingBrace(String template, int from) {
    boolean inString = false;
    boolean escaped = false;
    for (int i = from; i < template.length(); i++) {
      char c = template.charAt(i);
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (c == '\\') { escaped = true; continue; }
        if (c == '"') inString = false;
        continue;
      }
      if (c == '"') { inString = true; continue; }
      if (c == '}') return i;
    }
    return -1;
  }

  /** 安装时校验日志模板结构（占位符必须闭合且非空；与运行时用同一套扫描规则）。 */
  private static void validateLogTemplate(String template) {
    for (int i = 0; i < template.length(); i++) {
      char c = template.charAt(i);
      if (c == '{') {
        if (i + 1 < template.length() && template.charAt(i + 1) == '{') {
          i++;
          continue;
        }
        int end = closingBrace(template, i + 1);
        if (end < 0) throw new IllegalArgumentException("unclosed '{' in log message");
        if (template.substring(i + 1, end).trim().isEmpty()) {
          throw new IllegalArgumentException("empty expression in log message");
        }
        i = end;
      } else if (c == '}' && i + 1 < template.length() && template.charAt(i + 1) == '}') {
        i++;
      }
    }
  }

  /**
   * 轻量读值：变量名、字段链、数组下标、字面量。
   *
   * JDI 的 StackFrame **没有** evaluate()（那是 jdb 自己实现的解析器）；
   * 这里不造完整 Java 表达式解析器，只覆盖调试时最常用的读值。
   */
  private static String[] evaluatePrimary(StackFrame frame, String expression) throws Exception {
    String expr = expression.trim();
    if (expr.isEmpty()) throw new IllegalArgumentException("empty expression");
    if (expr.equals("null")) return new String[] { "null", "null" };
    if (expr.equals("true") || expr.equals("false")) return new String[] { "boolean", expr };
    if (expr.matches("-?\\d+")) return new String[] { "int", expr };
    if (expr.matches("-?\\d+\\.\\d+")) return new String[] { "double", expr };
    if (expr.length() >= 2 && expr.startsWith("\"") && expr.endsWith("\"")) {
      return new String[] { "java.lang.String", expr };
    }

    String[] parts = expr.split("\\.");
    String head = parts[0];
    int bracket = head.indexOf('[');
    String localName = bracket < 0 ? head : head.substring(0, bracket);
    LocalVariable local = null;
    for (LocalVariable candidate : frame.visibleVariables()) {
      if (candidate.name().equals(localName)) {
        local = candidate;
        break;
      }
    }
    if (local == null) throw new IllegalArgumentException("unknown variable: " + localName);

    Value value = frame.getValue(local);
    String type = local.typeName();
    value = applyIndex(value, bracket < 0 ? "" : head.substring(bracket));
    if (value instanceof ArrayReference) type = ((ArrayReference) value).type().name();
    if (value instanceof ObjectReference) type = ((ObjectReference) value).referenceType().name();

    for (int i = 1; i < parts.length; i++) {
      String part = parts[i];
      int indexAt = part.indexOf('[');
      String fieldName = indexAt < 0 ? part : part.substring(0, indexAt);
      if (value instanceof ObjectReference && !(value instanceof ArrayReference)) {
        ObjectReference object = (ObjectReference) value;
        Field field = object.referenceType().fieldByName(fieldName);
        if (field == null) throw new IllegalArgumentException("no field: " + fieldName);
        value = object.getValue(field);
        type = field.typeName();
      } else if (!fieldName.isEmpty()) {
        throw new IllegalArgumentException("not an object: " + fieldName);
      }
      value = applyIndex(value, indexAt < 0 ? "" : part.substring(indexAt));
    }
    return new String[] { type, format(value) };
  }

  private static Value applyIndex(Value value, String suffix) throws Exception {
    if (suffix == null || suffix.isEmpty()) return value;
    if (!(value instanceof ArrayReference)) throw new IllegalArgumentException("not an array");
    if (!suffix.startsWith("[") || !suffix.endsWith("]")) throw new IllegalArgumentException("bad index");
    int index = Integer.parseInt(suffix.substring(1, suffix.length() - 1));
    return ((ArrayReference) value).getValue(index);
  }

  private static void threads(String id) {
    for (ThreadReference thread : vm.allThreads()) {
      try {
        boolean current;
        synchronized (lock) { current = currentThread != null && currentThread.uniqueID() == thread.uniqueID(); }
        answer(id, "THREAD\t" + thread.uniqueID() + "\t" + b64(thread.name()) + "\t" + (current ? "1" : "0"));
      } catch (Exception ignored) {}
    }
    end(id);
  }

  private static void select(String id, long threadId) {
    for (ThreadReference thread : vm.allThreads()) {
      if (thread.uniqueID() == threadId) {
        synchronized (lock) { currentThread = thread; }
        answer(id, "OK");
        end(id);
        return;
      }
    }
    fail(id, "thread not found");
  }

  private static ThreadReference chooseThread() {
    List<ThreadReference> all = vm.allThreads();
    for (ThreadReference thread : all) {
      String name = "";
      try { name = thread.name(); } catch (Exception ignored) {}
      if (name.equals("Reference Handler") || name.equals("Finalizer") || name.equals("Signal Dispatcher")
          || name.equals("Attach Listener") || name.equals("Common-Cleaner") || name.equals("DestroyJavaVM")
          || name.equals("Notification Thread") || name.equals("process reaper")) continue;
      try {
        if (!thread.frames().isEmpty()) return thread;
      } catch (Exception ignored) {}
    }
    return all.isEmpty() ? null : all.get(0);
  }

  private static String format(Value value) {
    if (value == null) return "null";
    if (value instanceof StringReference) {
      return "\"" + ((StringReference) value).value().replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }
    if (value instanceof PrimitiveValue) return value.toString();
    if (value instanceof ArrayReference) {
      ArrayReference array = (ArrayReference) value;
      StringBuilder builder = new StringBuilder("[");
      int limit = Math.min(array.length(), 8);
      for (int i = 0; i < limit; i++) {
        if (i > 0) builder.append(", ");
        builder.append(format(array.getValue(i)));
      }
      if (array.length() > limit) builder.append(", ...");
      return builder.append("]").toString();
    }
    if (value instanceof ObjectReference) {
      ObjectReference object = (ObjectReference) value;
      return object.referenceType().name() + "@" + object.uniqueID();
    }
    return String.valueOf(value);
  }
}
`

/** 编译缓存目录（按源码内容哈希）。 */
async function ensureCompiled(ctx: Context, javac: string): Promise<string | undefined> {
  const hash = createHash('sha1').update(SOURCE).digest('hex').slice(0, 12)
  const dir = path.join(os.tmpdir(), 'dsh-devtools-jdi-debug', hash)
  const source = path.join(dir, 'JdiDebugTool.java')
  const compiled = path.join(dir, 'JdiDebugTool.class')
  await fs.mkdir(dir, { recursive: true })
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
  const result = await runDevCommand(ctx, [javac, '--release', '17', '-d', dir, source], { cwd: dir, timeoutMs: 120_000 })
  return result.code === 0 ? dir : undefined
}

/** 一个已连接的 JDI 调试会话。 */
export class JdiSession {
  private readonly process: SubprocessHandle
  private readonly lines
  private readonly pending = new Map<number, { resolve: (value: JdiResult) => void; lines: string[] }>()
  private nextId = 1
  private readyResolve!: () => void
  private readyReject!: (error: Error) => void
  private readonly readyPromise: Promise<void>
  private ready = false
  private disposed = false
  /**
   * 命令通道（stdin）断了没有。
   *
   * ★ 断了就**不能再写**：往一个已销毁的 Writable 写会抛 `ERR_STREAM_DESTROYED`，
   *   而 provider 的 stdin 是流 —— 不挂号 `error` 监听的话，一次 EPIPE 就会把
   *   整个宿主进程带走。这里把失败记下来，让 `command()` 诚实返回错误。
   */
  private channelError: string | undefined
  /**
   * 桥的生命周期日志（可选）。
   *
   * 桥是**独立的 JVM**：它怎么死的、什么时候死的，JS 这一侧以前一个字都看不到
   * （stderr 收了没人读、`done` 又在会话收尸之后才落地）。真机上"点跳过之后
   * 应用自己跑完"就是被这个盲区耽误的。
   */
  private readonly log: ((message: string) => void) | undefined
  private readonly spawnedAt = Date.now()
  private readonly listeners = new Set<(event: JdiEvent) => void>()

  private constructor(process: SubprocessHandle, log?: ((message: string) => void) | undefined) {
    this.process = process
    this.log = log
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    this.lines = readline.createInterface({ input: process.stdout! })
    this.lines.on('line', (line) => this.onLine(line))
    /* 桥不再说话（stdout 断了）和桥死了是两件事，分开记。 */
    this.lines.on('close', () => this.log?.('debug bridge stdout closed'))
    process.stdin?.on('error', (cause: Error) => {
      this.channelError ??= cause.message
      this.log?.(`debug bridge stdin error: ${cause.message}`)
    })
    void process.done.then((outcome) => {
      const uptime = Date.now() - this.spawnedAt
      const tail = this.stderrTail()
      /*
       * ★ 这行**无条件**打（不受 `disposed` 影响）：宿主收尸会先把会话标成
       *   disposed，如果只在 exit 事件里打，桥真正死掉的那一次反而看不到。
       */
      this.log?.(
        `debug bridge exited code=${String(outcome.exitCode)} signal=${String(outcome.signal)} after=${String(uptime)}ms` +
          (this.channelError === undefined ? '' : ` channel=${this.channelError}`) +
          (tail === '' ? '' : ` stderr=${tail}`),
      )
      if (!this.ready) {
        this.readyReject(new Error(`debug helper exited before ready (${String(outcome.exitCode)})`))
      }
      if (this.disposed) return
      this.disposed = true
      for (const pending of this.pending.values()) pending.resolve({ ok: false, error: `debug process exited (${String(outcome.exitCode)})` })
      this.pending.clear()
      const reason =
        `debug bridge exited (code ${String(outcome.exitCode)})` +
        (tail === '' ? '' : `: ${tail}`)
      this.emit({ kind: 'exit', reason })
    }).catch((error: unknown) => {
      this.readyReject(error instanceof Error ? error : new Error(String(error)))
    })
  }

  /** 桥保留的 stderr 尾巴（用于"它为什么死了"的唯一线索）。 */
  stderrTail(maxChars = 600): string {
    const reader = this.process.collected.stderr
    if (reader === undefined) return ''
    try {
      const text = reader.readFrom(0).text.trim()
      return text.length <= maxChars ? text : `…${text.slice(-maxChars)}`
    } catch {
      return ''
    }
  }

  /**
   * 启动并连接一个 JDWP 端口。
   * @param ctx - 上下文。
   * @param java - java 命令。
   * @param javac - javac 命令。
   * @param port - JDWP 端口。
   * @returns 会话；attach 失败时抛错。
   */
  static async connect(
    ctx: Context,
    java: string,
    javac: string,
    port: number,
    log?: ((message: string) => void) | undefined,
  ): Promise<JdiSession> {
    const dir = await ensureCompiled(ctx, javac)
    if (dir === undefined) throw new Error('Could not compile the JDI debug helper.')
    const handle = ctx.subprocess.spawn({
      argv: [java, '--add-modules', 'jdk.jdi', '-cp', dir, 'JdiDebugTool', String(port)],
      cwd: dir,
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: 1 << 20 },
      },
      graceMs: 1_000,
    })
    const session = new JdiSession(handle, log)
    log?.(`debug bridge spawned port=${String(port)}`)
    await session.readyPromise
    return session
  }

  /** 订阅事件。 */
  onEvent(listener: (event: JdiEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 发一条命令。 */
  async command(command: string, ...args: readonly string[]): Promise<JdiResult> {
    if (this.disposed) return { ok: false, error: 'debug session disposed' }
    /*
     * ★ 通道断了就**别再写**：写进已销毁的流要么抛 `ERR_STREAM_DESTROYED`，要么
     *   派发一个没人接的 `error` 事件（直接崩宿主）。返回可读错误，宿主据此把
     *   「调试桥已失去命令通道」显示给用户（桥会把目标 VM 停住，应用不会自己跑完）。
     */
    if (this.channelError !== undefined) {
      return { ok: false, error: `debug bridge lost its command channel: ${this.channelError}` }
    }
    const id = this.nextId++
    if (process.env.DSH_JDI_TRACE === '1') console.log(`[jdi:trace] > ${String(id)} ${command}`)
    return await new Promise<JdiResult>((resolve) => {
      this.pending.set(id, { resolve, lines: [] })
      try {
        this.process.stdin!.write(`${String(id)}\t${command}${args.length === 0 ? '' : `\t${args.join('\t')}`}\n`)
      } catch (cause) {
        this.pending.delete(id)
        this.channelError ??= cause instanceof Error ? cause.message : String(cause)
        resolve({ ok: false, error: `debug bridge lost its command channel: ${this.channelError}` })
      }
    })
  }

  /**
   * 设置断点（同一位置再次调用 = 原地替换 condition / logMessage / hitCondition）。
   * @param className - 全限定类名。
   * @param line - 1-based 行号。
   * @param condition - 条件表达式（空 = 无条件）。
   * @param logMessage - 日志消息模板（空 = 不输出日志）。
   * @param hitCondition - 命中次数条件（空 = 每次命中都算）。
   */
  async setBreakpoint(
    className: string,
    line: number,
    condition?: string,
    logMessage?: string,
    hitCondition?: string,
  ): Promise<JdiResult> {
    return await this.command(
      'SET',
      base64(className),
      String(line),
      base64(condition ?? ''),
      base64(logMessage ?? ''),
      base64(hitCondition ?? ''),
    )
  }

  /** 清除断点。 */
  async clearBreakpoint(className: string, line: number): Promise<JdiResult> {
    return await this.command('CLEAR', base64(className), String(line))
  }

  /** 清除全部断点。 */
  async clearAll(): Promise<JdiResult> {
    return await this.command('CLEARALL')
  }

  /** 继续。 */
  async resume(): Promise<JdiResult> {
    return await this.command('CONT')
  }

  /** 暂停。 */
  async pause(): Promise<JdiResult> {
    return await this.command('PAUSE')
  }

  /** 单步。 */
  async step(mode: 'over' | 'into' | 'out'): Promise<JdiResult> {
    return await this.command('STEP', mode)
  }

  /** 栈帧。 */
  async frames(): Promise<JdiResult> {
    return await this.command('FRAMES')
  }

  /** 局部变量。 */
  async variables(frame: number): Promise<JdiResult> {
    return await this.command('VARS', String(frame))
  }

  /** 求值。 */
  async evaluate(frame: number, expression: string): Promise<JdiResult> {
    return await this.command('EVAL', String(frame), base64(expression))
  }

  /** 线程列表。 */
  async threads(): Promise<JdiResult> {
    return await this.command('THREADS')
  }

  /** 选择线程。 */
  async selectThread(id: string): Promise<JdiResult> {
    return await this.command('SELECT', id)
  }

  /**
   * 用这条**已建立**的 JDWP 连接做热替换（票 07）。
   *
   * @param definitions - 类名 + 新字节码。
   * @returns 结果；`disconnected` 表示连接中途没了（调用方应回落独立连接）。
   */
  async redefineClasses(definitions: readonly JdiClassDefinition[]): Promise<JdiRedefineResult> {
    if (definitions.length === 0) return { ok: true, count: 0, skipped: [] }
    if (this.disposed) {
      return { ok: false, count: 0, skipped: [], disconnected: true, error: 'debug session disposed' }
    }
    const args: string[] = [String(definitions.length)]
    for (const definition of definitions) {
      args.push(base64(definition.name), Buffer.from(definition.bytes).toString('base64'))
    }
    const result = await this.command('REDEFINE', ...args)
    const redefined = result.redefined
    if (redefined?.disconnected === true) {
      return {
        ok: false,
        count: 0,
        skipped: [],
        disconnected: true,
        error: result.error ?? 'debug connection was lost',
      }
    }
    if (!result.ok || redefined === undefined) {
      const error = result.error ?? 'redefine failed'
      return {
        ok: false,
        count: redefined?.count ?? 0,
        skipped: redefined?.skipped ?? [],
        // helper 进程退出 / 会话已 dispose 时命令会以文本错误回来：同样算断连。
        ...(isDisconnectedError(error) ? { disconnected: true } : {}),
        error,
      }
    }
    return { ok: true, count: redefined.count, skipped: redefined.skipped }
  }

  /** 关闭。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    /* 排查用：收桥就是"放跑目标 VM"的动作，必须留痕（谁收的由调用方打日志）。 */
    this.log?.('debug bridge dispose requested')
    /*
     * `dispose()` 是**收尸路径**，不能抛：调用方（会话退出 / run 落定）在
     * finally 里收尾，这里抛一下就会把「退出原因」「状态落定」全跳过 ——
     * 真机上表现为会话永远停在 paused、日志里也没有 exit 那一行。
     */
    try {
      if (this.channelError === undefined) this.process.stdin?.write('0\tQUIT\n')
    } catch {
      // 通道已经断了：直接进入终止流程。
    }
    try {
      this.process.terminate()
    } catch {
      // provider 已经收过尸。
    }
    try {
      this.lines.close()
    } catch {
      // 已经关了。
    }
  }

  private onLine(line: string): void {
    if (process.env.DSH_JDI_TRACE === '1' && line !== '') {
      const short = line.length > 120 ? `${line.slice(0, 120)}…` : line
      console.log(`[jdi:trace] < ${short}`)
    }
    if (line === 'READY') {
      this.ready = true
      this.readyResolve()
      return
    }
    if (line.startsWith('FAIL')) {
      this.readyReject(new Error(line.replace(/^FAIL\s*/u, '')))
      return
    }
    if (line.startsWith('E\t')) {
      const parts = line.split('\t')
      if (parts[1] === 'PAUSED') {
        this.emit({ kind: 'paused', paused: { reason: (parts[2] as JdiPaused['reason']) ?? 'breakpoint', threadId: parts[3] ?? '0' } })
      } else if (parts[1] === 'RESUMED') {
        this.emit({ kind: 'resumed' })
      } else if (parts[1] === 'OUTPUT') {
        this.emit({
          kind: 'output',
          output: {
            category: parts[2] === 'error' ? 'error' : 'log',
            text: fromBase64(parts[3] ?? ''),
          },
        })
      } else if (parts[1] === 'EXIT') {
        this.emit({ kind: 'exit', reason: fromBase64(parts[2] ?? '') })
      }
      return
    }
    const match = /^R(\d+)\t(.*)$/u.exec(line)
    if (match === null) return
    const id = Number(match[1])
    const entry = this.pending.get(id)
    if (entry === undefined) return
    const body = match[2] ?? ''
    if (body === 'END') {
      this.pending.delete(id)
      entry.resolve(this.parseResult(entry.lines))
      return
    }
    entry.lines.push(body)
  }

  private parseResult(lines: readonly string[]): JdiResult {
    let ok = true
    let error: string | undefined
    const frames: JdiFrame[] = []
    const variables: JdiVariable[] = []
    const threads: JdiThread[] = []
    let evaluation: { type: string; value: string } | undefined
    let redefined: { count: number; skipped: string[]; disconnected?: boolean } | undefined
    for (const line of lines) {
      const parts = line.split('\t')
      if (parts[0] === 'ERROR') {
        ok = false
        error = fromBase64(parts[1] ?? '')
      } else if (parts[0] === 'REDEFINED') {
        redefined = { count: Number(parts[1] ?? 0), skipped: [] }
      } else if (parts[0] === 'SKIP') {
        if (redefined === undefined) redefined = { count: 0, skipped: [] }
        redefined.skipped.push(fromBase64(parts[1] ?? ''))
      } else if (parts[0] === 'DISCONNECTED') {
        ok = false
        error = fromBase64(parts[1] ?? '')
        redefined = { count: 0, skipped: [], disconnected: true }
      } else if (parts[0] === 'FRAME') {
        frames.push({
          index: Number(parts[1]),
          className: fromBase64(parts[2] ?? ''),
          method: fromBase64(parts[3] ?? ''),
          line: Number(parts[4]),
          ...(parts[5] === undefined || parts[5] === '' ? {} : { sourceName: fromBase64(parts[5]) }),
        })
      } else if (parts[0] === 'VAR') {
        variables.push({ name: fromBase64(parts[1] ?? ''), type: fromBase64(parts[2] ?? ''), value: fromBase64(parts[3] ?? '') })
      } else if (parts[0] === 'THREAD') {
        threads.push({ id: parts[1] ?? '', name: fromBase64(parts[2] ?? ''), current: parts[3] === '1' })
      } else if (parts[0] === 'EVAL') {
        evaluation = { type: fromBase64(parts[1] ?? ''), value: fromBase64(parts[2] ?? '') }
      }
    }
    return {
      ok,
      ...(error === undefined ? {} : { error }),
      ...(frames.length === 0 ? {} : { frames }),
      ...(variables.length === 0 ? {} : { variables }),
      ...(threads.length === 0 ? {} : { threads }),
      ...(evaluation === undefined ? {} : { evaluation }),
      ...(redefined === undefined ? {} : { redefined }),
    }
  }

  private emit(event: JdiEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }
}

/** Base64（UTF-8）。 */
function base64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

/**
 * 错误文本是否表示「JDWP 连接已经没了」（而不是 VM 拒绝结构变化）。
 *
 * 只在命令**没有**带回结构化 `disconnected` 时兜底用：helper 进程退出会让
 * 在途命令以 `debug process exited (...)` 结束，会话 dispose 后是
 * `debug session disposed`。VM 拒绝结构变化走的是 `UnsupportedOperationException`
 * / `ERROR ...`，绝不能算断连 —— 否则会误回落独立工具（那时它必然连不上）。
 * @param message - 命令错误文本。
 * @returns 是断连时为 true。
 */
export function isDisconnectedError(message: string | undefined): boolean {
  if (message === undefined) return false
  return /VMDisconnectedException|connection is closed|debug process exited|debug session disposed|debugger is not attached/iu.test(
    message,
  )
}

/** 解码。 */
function fromBase64(value: string): string {
  return Buffer.from(value, 'base64').toString('utf8')
}

/** 从 java 路径推 javac。 */
export function jdiJavacFor(java: string): string {
  return javacFor(java)
}

/**
 * 从 java 路径推 javac（`java` 是 PATH 里的命令时退回 `javac`）。
 *
 * 只服务核心自己的 JDI 调试小工具；dev 编译用的 javac 由语言插件按工作区
 * 工具链解析。
 * @param java - java 可执行文件（绝对路径或命令名）。
 * @returns javac 命令。
 */
export function javacFor(java: string): string {
  const base = path.basename(java).toLowerCase()
  if (base !== 'java' && base !== 'java.exe') return 'javac'
  const dir = path.dirname(java)
  if (dir === '.' || dir === '') return 'javac'
  return path.join(dir, process.platform === 'win32' ? 'javac.exe' : 'javac')
}
