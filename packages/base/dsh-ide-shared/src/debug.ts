/**
 * 调试后端端口与跨包数据形状（ADR-0033 第 2 条）。
 *
 * ## 为什么在 shared
 *
 * 语言插件（Node 的 CDP、Python 的 DAP、Java 的 JDI）要**实现**这个端口，
 * 而依赖方向是 `语言插件 → shared`、`runs → shared`，语言插件不能 import
 * 核心。端口与它引用的栈帧 / 变量 / 线程 / 求值形状因此放在这里；核心的
 * `runs` 再从本模块取（`runs/src/contract.ts` 继续 re-export 那四个数据形状，
 * 客户端契约不需要改 import）。
 *
 * ## 这个模块是什么
 *
 * 核心的调试会话（`runs/src/debug/session.ts`）只认这些方法：它负责状态机、
 * 断点注册表、事件流与快照；「怎么跟目标说话」全在端口另一侧。JDI、DAP、
 * CDP 都是实现 —— 端口把具体调试器隔开，核心不认识任何语言或协议。
 *
 * ## 为什么断点位置是「路径 + 行号」，不是「类名 + 行号」
 *
 * 类名是 JDI 的私有形状：Python 的断点是 `source + line`，CDP 是 script URL +
 * 行号，DAP 也是 `source + line`。适配器自己把路径翻译成目标位置，只把
 * **不透明的** `location` 交回来给界面定位（JDI = 类名；CDP = breakpointId；
 * DAP = source reference）。共享契约里出现 `className` 断点身份就是把一门语言
 * 的实现泄漏进核心（ADR-0033 第 5 条）。
 *
 * ## 失败必须带原因
 *
 * 调试的所有失败方式都是静默的：命令通道断了、目标已经退出、这一行没有可
 * 执行代码。「paused 但没有调用栈」和「没停住」在界面上长得一模一样，所以
 * 每个读取结果都带 `ok` + `error`，由会话写进快照的 `message`。
 */

// ─────────────────────────── 跨包数据形状 ───────────────────────────

/** 一帧调用栈。 */
export interface DebugFrame {
  readonly index: number
  readonly className: string
  readonly method: string
  readonly line: number
  /** 工作区相对的源码路径；映射不到时省略。 */
  readonly path?: string
}

/** 一个局部变量。 */
export interface DebugVariable {
  readonly name: string
  readonly type: string
  readonly value: string
}

/** 一个线程。 */
export interface DebugThread {
  readonly id: string
  readonly name: string
  readonly current: boolean
}

/** 一次求值结果。 */
export interface DebugEvaluation {
  readonly type: string
  readonly value: string
}

// ─────────────────────────── 端口 ───────────────────────────

/** 一个源码位置（工作区相对路径 + 1-based 行号）。 */
export interface DebugSourcePosition {
  readonly path: string
  /**
   * 1-based 行号。
   *
   * 后端按自己的口径校验（JDI 会拒绝"这一行没有可执行代码"；CDP 转 0-based
   * 后交给 V8）；核心不判断一行能不能停 —— 那是语言知识（ADR-0033 第 10 条）。
   */
  readonly line: number
  /**
   * 条件断点的表达式（可选）。
   *
   * 语义由后端解释：DAP 原样交给适配器的 `condition`；JDI 在命中时用同一套
   * 表达式求值器求值，只有 `true` 才暂停。省略 / 空串 = 普通断点。
   */
  readonly condition?: string
  /**
   * 日志断点的消息模板（可选）。
   *
   * 命中后求值 / 格式化并写到调试输出，**不暂停**。DAP 原样交给适配器的
   * `logMessage`；JDI 用 `{表达式}` 插值。省略 / 空串 = 普通断点。
   */
  readonly logMessage?: string
  /**
   * 命中次数断点的条件（可选）。
   *
   * 计数从 1 开始，只在满足条件时暂停 / 输出日志。支持 `>= 3`、`> 3`、`== 3`、
   * `<= 3`、`< 3`、`!= 3`、`% 3` 以及裸整数 `3`（等价 `>= 3`）。DAP 原样交给
   * 适配器的 `hitCondition`；JDI 由内置 helper 解释并拒绝无法解析的表达式。
   * 省略 / 空串 = 不限制命中次数。
   */
  readonly hitCondition?: string
}

/**
 * 给一条**已存在**的断点设置 / 修改 / 清空条件、命中次数与日志消息。
 *
 * 省略的字段 = 不改；`null` = 清空；字符串 = 设置。这样「只改条件、保留日志」
 * 与「清空日志」不会混淆。旧调用方不传这个形状，保持普通断点行为。
 */
export interface DebugBreakpointOptions {
  readonly condition?: string | null
  readonly hitCondition?: string | null
  readonly logMessage?: string | null
}

/** 一条断点在目标里的落地结果。 */
export interface DebugBreakpointResult {
  readonly ok: boolean
  /** 目标侧的位置标识（对核心不透明；JDI = 全限定类名，CDP = breakpointId）。 */
  readonly location?: string
  /** 装不上时的原因（原文，界面直接显示）。 */
  readonly error?: string
}

/** 继续 / 暂停 / 单步这类控制命令的结果。 */
export interface DebugCommandResult {
  readonly ok: boolean
  readonly error?: string
}

/** 后端推上来的事件（语言中立）。 */
export type DebugBackendEvent =
  | {
      readonly kind: 'paused'
      readonly reason: 'breakpoint' | 'step' | 'pause'
    }
  | { readonly kind: 'resumed' }
  | {
      /** 目标 / 适配器产生的调试输出（日志断点、条件求值错误等）。 */
      readonly kind: 'output'
      readonly text: string
      readonly category: 'log' | 'error'
    }
  | { readonly kind: 'exit'; readonly reason: string }

/** 读调用栈的结果。 */
export interface DebugFramesResult {
  readonly ok: boolean
  readonly frames: readonly DebugFrame[]
  readonly error?: string
}

/** 读变量的结果。 */
export interface DebugVariablesResult {
  readonly ok: boolean
  readonly variables: readonly DebugVariable[]
  readonly error?: string
}

/** 读线程的结果。 */
export interface DebugThreadsResult {
  readonly ok: boolean
  readonly threads: readonly DebugThread[]
  readonly error?: string
}

/** 求值结果。 */
export interface DebugEvaluationResult {
  readonly ok: boolean
  readonly evaluation?: DebugEvaluation
  readonly error?: string
}

/** 调试输出的一条（日志断点的输出 / 条件或日志模板求值失败的说明）。 */
export interface DebugOutput {
  readonly text: string
  /** `log` = 日志断点输出；`error` = 求值 / 格式化失败（可读原因）。 */
  readonly category: 'log' | 'error'
}

/** 共享连接重定义的一个类（JVM 专属；ADR-0033 第 9 条）。 */
export interface DebugClassDefinition {
  /** 二进制类名（`com.foo.Bar` / `com.foo.Bar$Inner`）。 */
  readonly name: string
  /** 新的 `.class` 字节码（**不是**文件路径：跨包形状只放字节）。 */
  readonly bytes: Uint8Array
}

/** 一次共享连接重定义的结果。 */
export interface DebugRedefineResult {
  readonly ok: boolean
  readonly count: number
  readonly skipped: readonly string[]
  /**
   * 调试连接已断（VM 退出 / 适配器没了）。
   *
   * ★ 与「目标拒绝这次重定义」区分：断连 → 调用方回落独立工具（动态 attach）；
   *   拒绝 → 回落容器/整进程重启。调用方不要解析 error 文本。
   */
  readonly disconnected?: boolean
  readonly error?: string
}

/**
 * 热替换（JVM 的 `redefineClasses`）。
 *
 * JDWP 单连接，调试会话活着时语言插件不能再 attach 同一条连接，所以热替换
 * 只能复用调试会话已持有的连接。这不是调试标准的一部分：别的语言没有这个
 * 能力，P4 会把它挪到 dev loop 的共享句柄上（ADR-0033 第 9 条）。
 */
export interface DebugHotSwap {
  /** 连接现在能不能用（会话判活之后再看这里）。 */
  available(): boolean
  redefine(definitions: readonly DebugClassDefinition[]): Promise<DebugRedefineResult>
}

/**
 * 调试后端端口。
 *
 * 实现方负责：连接目标、把源码位置翻译成目标位置、把目标事件翻译成
 * {@link DebugBackendEvent}、读线程/栈帧/变量/求值、清理自己的进程。
 * 实现方**不负责**：会话状态机、断点注册表、静音、快照与事件广播。
 */
export interface DebugBackend {
  /** 订阅暂停 / 继续 / 退出事件。 */
  onEvent(listener: (event: DebugBackendEvent) => void): () => void
  /**
   * 在源码位置装断点（同一位置重复调用由会话去重）。
   *
   * 同一位置再次调用表示**原地替换**配置：后端必须用新的 `condition` /
   * `hitCondition` / `logMessage` 覆盖旧请求（DAP 整组重发；JDI 替换该行
   * 请求），不得留下旧条件的重复断点。省略字段 = 普通断点。
   */
  setBreakpoint(at: DebugSourcePosition): Promise<DebugBreakpointResult>
  /**
   * 取消断点。
   *
   * `location` 是 {@link setBreakpoint} 当时回报的标识（会话记着它）；省略时
   * 后端按路径重新推导。
   */
  clearBreakpoint(at: DebugSourcePosition & { readonly location?: string | undefined }): Promise<void>
  /** 撤掉目标里的全部断点（静音 / 清空用）。 */
  clearAllBreakpoints(): Promise<void>
  resume(): Promise<DebugCommandResult>
  pause(): Promise<DebugCommandResult>
  step(mode: 'over' | 'into' | 'out'): Promise<DebugCommandResult>
  threads(): Promise<DebugThreadsResult>
  frames(): Promise<DebugFramesResult>
  variables(frameIndex: number): Promise<DebugVariablesResult>
  /** 在当前栈帧上下文里求值。 */
  evaluate(frameIndex: number, expression: string): Promise<DebugEvaluationResult>
  /** 切换当前线程（JDI 的「当前线程」决定栈与变量）。 */
  selectThread(threadId: string): Promise<void>
  /** 热替换能力（可选：只有 JVM 后端有）。 */
  readonly hotSwap?: DebugHotSwap | undefined
  /** 关闭连接并回收自己的进程（必须幂等）。 */
  dispose(): void
}

// ─────────────────────────── 浏览器调试目标 ───────────────────────────

/**
 * 浏览器调试目标的页面地址约定：运行配置的 **expected port** → `http://localhost:<port>`。
 *
 * 为什么只认 expected port：dev server 的端口只有用户配置里这一个事实；
 * 从 argv / 日志里猜端口会把「调试连错页面」变成静默错误。没有配置端口时返回
 * `undefined`，由宿主给可读失败（**不猜**）。
 *
 * @param config - 运行配置（只看 `port.expected`）。
 * @returns 页面地址；端口缺失 / 越界时 undefined。
 */
export function browserDebugPageUrlOf(config: {
  readonly port?: { readonly expected?: number | undefined } | undefined
}): string | undefined {
  const port = config.port?.expected
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  return `http://localhost:${String(port)}`
}

/** 同进程调试后端的不透明句柄（核心按 DebugBackend 端口收窄）。 */
export interface DebugBackendLike {
  /** 关闭连接并回收后端进程（必须幂等）。 */
  dispose(): void
}
