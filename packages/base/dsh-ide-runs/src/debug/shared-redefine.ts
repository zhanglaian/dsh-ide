/**
 * 调试会话共享连接 → 热更新执行端口的**适配函数**（票 07）。
 *
 * ## 为什么需要这层
 *
 * JDWP 同一时刻只接受一个连接（`service.ts` 里已写明）。调试会话 attach 后，
 * 语言插件 spawn 的 `RedefineTool` 再 SocketAttach 同一端口会 `Connection
 * refused` —— 调试中热更新本来必坏。所以调试会话活着时，热更新必须复用这条
 * 已持有的 JDI 连接（{@link DebugSession.redefineClasses}）。
 *
 * ## 包边界（为什么这里是「结构等价」而不是直接 import 类型）
 *
 * 依赖方向是 `lang-java → shared`、`runs → shared`：`runs` 不 import 语言插件，
 * 语言插件也不 import `runs`。语言插件侧的 `reload-ports.ts` 声明了
 * `SharedRedefineChannel`（`available()` + `redefine(definitions)`，definitions
 * 是语言无关的「类名 + 字节码」）；这里导出的接口**结构完全一致**，接线代码
 * （`service.ts` 创建 dev loop 时）把本工厂的产物直接当语言插件的通道传进去，
 * 不需要任何一侧 import 另一侧。
 *
 * ## 接缝（票 07 遗留，需在 service.ts 完成，约两行）
 *
 * 语言插件的 `reloadPorts` 已经能从 `JvmDevLoopOptions.reloadPorts` 一路透传到
 * `DevSession`；只差「core 把通道交给 loop」这一步。建议接线：
 *
 * ```ts
 * // service.ts：devLoopFor() 里
 * const loop = registration.create({
 *   root,
 *   host: this.devRuntimeHost(),
 *   reloadPorts: {
 *     sharedRedefine: sharedRedefineChannel(() => this.liveDebugSession(root)),
 *   },
 * })
 * ```
 *
 * 前提：`DevLoopContext` 增加可选的 `reloadPorts`（或等价通道字段）。`create`
 * 的签名在 shared 里，本票（范围只有 `runs/src/debug/` 与 lang-java 两个
 * dev 文件）不改 shared/service.ts，故只交付这个适配函数。
 */
import type { DebugClassDefinition, DebugRedefineResult } from '@zhangzhian/dsh-ide-shared/debug'
import type { DebugSession } from './session.js'

/** 共享重定义的一个类（结构等价 lang-java 的 `SharedClassDefinition`）。 */
export interface SharedRedefineClass {
  /** 二进制类名（`com.foo.Bar` / `com.foo.Bar$Inner`）。 */
  readonly name: string
  /** 新的 `.class` 字节码（**不是**文件路径：跨包形状只放字节）。 */
  readonly bytes: Uint8Array
}

/** 共享通道一次重定义的结果（结构等价 lang-java 的 `SharedRedefineOutcome`）。 */
export interface SharedRedefineOutcome {
  readonly ok: boolean
  readonly count: number
  readonly skipped?: readonly string[]
  /**
   * 调试连接已断（VM 退出 / helper 进程没了）。
   *
   * ★ 与「VM 拒绝结构变化」区分：断连 → 语言插件回落独立工具（动态 attach）；
   *   结构变化 → 回落容器/整进程重启。调用方不要解析 error 文本。
   */
  readonly disconnected?: boolean
  readonly error?: string
}

/** 调试会话共享通道（结构等价 lang-java 的 `SharedRedefineChannel`）。 */
export interface SharedRedefineChannel {
  /** 当前是否有活的调试会话占着 JDWP 连接。 */
  available(): boolean
  /** 用调试会话已持有的 JDI 连接重定义（不新开 JDWP 连接）。 */
  redefine(definitions: readonly SharedRedefineClass[]): Promise<SharedRedefineOutcome>
}

/**
 * 本适配器要求的最小会话面（`DebugSession` 天然满足；单测可用 fake）。
 *
 * 只抽这两条：`available` 判活，`redefineClasses` 执行 —— 不把整个调试面板
 * 拖进「热更新能不能用」的判断里。
 */
export interface SharedRedefineSource {
  /** 会话是否还能执行 JDI 命令。 */
  redefineAvailable(): boolean
  /** 复用已持有的 JDI 连接重定义。 */
  redefineClasses(definitions: readonly DebugClassDefinition[]): Promise<DebugRedefineResult>
}

/**
 * 由「当前调试会话」取一个共享通道。
 *
 * `getSession` 每次调用都重新取：调试会话退出/断开后自然变成 `undefined`
 * （或 `redefineAvailable()` 为 false），共享通道随之失效 → 语言插件回落独立
 * 工具；重新 attach 后同一个通道又可用。不要在工厂里缓存会话。
 *
 * @param getSession - 取当前（可能为 undefined 的）调试会话。
 * @returns 供热更新执行端口使用的通道。
 */
export function sharedRedefineChannel(getSession: () => SharedRedefineSource | undefined | null): SharedRedefineChannel {
  return {
    available(): boolean {
      const session = getSession()
      return session !== undefined && session !== null && session.redefineAvailable()
    },
    async redefine(definitions: readonly SharedRedefineClass[]): Promise<SharedRedefineOutcome> {
      const session = getSession()
      if (session === undefined || session === null || !session.redefineAvailable()) {
        return {
          ok: false,
          count: 0,
          skipped: [],
          disconnected: true,
          error: 'no live debug session owns the JDWP connection',
        }
      }
      const result = await session.redefineClasses(definitions)
      return {
        ok: result.ok,
        count: result.count,
        skipped: result.skipped,
        ...(result.disconnected === true ? { disconnected: true } : {}),
        ...(result.error === undefined ? {} : { error: result.error }),
      }
    },
  }
}

/**
 * 便捷：直接持有某个 `DebugSession` 实例时的通道（会话对象变化时别用它）。
 * @param session - 调试会话。
 * @returns 通道。
 */
export function sharedRedefineChannelOf(session: DebugSession): SharedRedefineChannel {
  return sharedRedefineChannel(() => session)
}
