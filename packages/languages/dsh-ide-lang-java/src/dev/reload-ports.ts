/**
 * 热更新动作的**可注入执行端口**（票 10）。
 *
 * `decideReload` 只决定"该做什么"；真正做事的动作（JDI 重定义 / devtools
 * 上下文重启 / 整进程重启）通过这个端口接口调用。生产环境由 `DevSession` 提供
 * 真实实现；单测用 fake 端口断言**调用序列**（不要求真 JVM），真机只验实际生效。
 *
 * ## 票 04：端口是"能力"的镜像
 *
 * `restartProcess` 是**可选端口**：只有旧 `devStart` 会话（自己拥有进程）才提供它。
 * 普通运行的 attach 会话不提供 → `performReload` 即使拿到 restart-process 决策也
 * 绝不执行（防御性兜底；决策表本身在 `canRestartProcess: false` 时只产出拒绝）。
 */
import type { ReloadDecision } from './reload-decision.js'

/**
 * 共享重定义通道的一个类（票 07）：二进制类名 + 新字节码。
 *
 * ★ **语言无关的跨包形状**：`runs` 包（调试会话所在侧）不 import 语言插件的
 *   类型，反之亦然；两边只靠结构等价对接。字节码而不是文件路径，是因为文件
 *   读取属于语言插件（它知道 `target/classes` 在哪）。
 */
export interface SharedClassDefinition {
  readonly name: string
  readonly bytes: Uint8Array
}

/** 共享通道一次重定义的结果（票 07）。 */
export interface SharedRedefineOutcome {
  readonly ok: boolean
  readonly count: number
  readonly skipped?: readonly string[]
  /**
   * 调试连接已断（VM 退出 / helper 进程没了）。
   *
   * ★ 和「VM 拒绝结构变化」是两回事：断连时回落**独立连接**（票 06 的动态
   *   attach）；结构变化仍按原决策回落容器/整进程重启。不要解析 error 文本。
   */
  readonly disconnected?: boolean
  readonly error?: string
}

/**
 * 调试会话共享的 JDWP 连接（票 07）。
 *
 * 由运行层（`runs` 的 `sharedRedefineChannel(...)`）实现，经 `reloadPorts`
 * 注入到 `DevSession`。JDWP 单连接：调试会话占用连接时，热更新**必须**走这条
 * 通道，不能再 spawn 独立 JDI 工具 SocketAttach。
 */
export interface SharedRedefineChannel {
  /** 现在有没有活的调试会话占着这条 JDWP 连接。 */
  available(): boolean
  /** 用调试会话已持有的 JDI 连接重定义，不新开 JDWP 连接。 */
  redefine(definitions: readonly SharedClassDefinition[]): Promise<SharedRedefineOutcome>
}

/** 一次重定义的结果（端口形状）。 */
export interface RedefineOutcome {
  readonly ok: boolean
  readonly count: number
  /** 成功但被跳过的类（多是"类还没被加载"）：也要可见，不能静默。 */
  readonly skipped?: readonly string[]
  /**
   * 失败分类（票 04）：`jdwp-unreachable` / `class-not-loaded` /
   * `module-mismatch` / `vm-rejected` / `helper-failed`。上游据此给不同的
   * warning code，不解析 error 文本。
   */
  readonly code?: string
  readonly error?: string
}

/** 动作端口。 */
export interface ReloadPorts {
  /** JDI / JRebel / JBR 就地替换；返回是否成功（失败时上游会重新决策为结构变化）。 */
  readonly redefine: () => Promise<RedefineOutcome>
  /** spring-boot-devtools 上下文重启（进程不退出）。 */
  readonly restartContainer: () => Promise<void>
  /**
   * 冷启动替代进程（整进程重启）。
   *
   * ★ 可选：只有旧 `devStart` 会话提供（它拥有进程）。attach 会话**没有**这个
   *   端口 —— 用户进程不能被保存动作杀掉（票 04 / D9）。
   */
  readonly restartProcess?: () => Promise<void>
  /**
   * 调试会话共享连接（票 07，可选）。
   *
   * 有活调试会话时 `redefine` 端口优先走它（复用已持有的 JDI VM，不新开
   * JDWP 连接）；连接中途断掉则自动回落独立工具并留下可见 warning。
   */
  readonly sharedRedefine?: SharedRedefineChannel
}

/** 一次执行的结果（给日志/状态用）。 */
export interface ReloadExecution {
  readonly action: ReloadDecision['action']
  readonly strategy: ReloadDecision['strategy']
  readonly message: string
  /** 这次是否真的调用了动作（compile-error / 拒绝 / 没有重启端口时 false）。 */
  readonly ran: boolean
  /** redefine 的返回（非 redefine 动作时 undefined）。 */
  readonly redefine?: RedefineOutcome
}

/**
 * 按决策调用端口。
 *
 * @param decision - `decideReload` 的结果。
 * @param ports - 动作端口。
 * @returns 执行结果。
 */
export async function performReload(decision: ReloadDecision, ports: ReloadPorts): Promise<ReloadExecution> {
  if (decision.action === 'compile-error' || decision.action === 'not-hot-swappable') {
    // 两种终态动作都**不执行任何端口**：编译失败与拒绝都必须让进程保持原样。
    return { action: decision.action, strategy: decision.strategy, message: decision.message, ran: false }
  }
  if (decision.action === 'redefine') {
    const result = await ports.redefine()
    return {
      action: decision.action,
      strategy: decision.strategy,
      message: decision.message,
      ran: true,
      redefine: result,
    }
  }
  if (decision.action === 'restart-container') {
    await ports.restartContainer()
    return { action: decision.action, strategy: decision.strategy, message: decision.message, ran: true }
  }
  // restart-process：没有端口 = 这条会话本来就不许重启进程。不假装执行过。
  if (ports.restartProcess === undefined) {
    return {
      action: decision.action,
      strategy: 'none',
      message: 'Process restart refused: this instance has no full-process restart capability; the process is still running (not restarted).',
      ran: false,
    }
  }
  await ports.restartProcess()
  return { action: decision.action, strategy: decision.strategy, message: decision.message, ran: true }
}
