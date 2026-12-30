/**
 * **启动期 JDWP 参数**（运行 / 热更新 / 调试共用的唯一一份拼法）。
 *
 * ## 为什么不是"运行时 attach"（票 06 的实测结论）
 *
 * JDK 21 的 `jdwp.dll` 只导出 `Agent_OnLoad` / `Agent_OnUnload` /
 * `debugInit_startDebuggingViaCommand`，**没有 `Agent_OnAttach`** —— 运行中的 JVM
 * 不能通过 Attach API / JVMTI 动态加载 JDWP（详见 `jdwp-attach-tool.ts` 文件头）。
 * 所以"零监听热更新"只能**启动时预装、按需开启**：
 *
 * - 运行 / 热更新：`onjcmd=y` —— JDWP 库加载了但**不监听、不挂起**（spike 实测
 *   启动开销 +7ms），开热更新时再 `jcmd <pid> VM.start_java_debugging` 才监听；
 * - 调试：`suspend=y`（不带 `onjcmd`）—— JVM 停在启动阶段，等调试器 attach。
 *
 * ## 端口必须启动时定死
 *
 * JDWP 的 `address=0`（让内核挑端口）拿不到真实端口：`VM.start_java_debugging`
 * 只会把启动参数里的地址报回来。所以端口在写 argv 时就固定（宿主用
 * `findFreePort` 选），之后不可改 —— 端口生命周期 = JVM 生命周期。
 *
 * 与 `jdwp-attach-tool.ts` 的 `jdwpAttachOptions()`（动态 attach 用的
 * `transport=...` 片段）刻意分开：这里是完整的 `-agentlib:jdwp=...` 启动参数，
 * 那是给 Attach API 传的 agent 选项，两个生命周期阶段不能混。
 */

/** 只监听本机回环：不要把 JDWP 暴露到局域网。 */
const LOOPBACK = '127.0.0.1'

/**
 * 校验 JDWP 端口并拼回环地址。
 * @param port - 端口（1..65535 的整数）。
 * @returns `127.0.0.1:<port>`。
 */
function loopbackAddressOf(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`JDWP port must be an integer in 1..65535, got ${String(port)}`)
  }
  return `${LOOPBACK}:${String(port)}`
}

/**
 * 普通运行 / 热更新启动的 JDWP 参数：预装但不监听，开热更新时用 jcmd 开启。
 *
 * `suspend=n` 是硬要求：预装阶段绝不能挂住应用线程；`onjcmd=y` 让 JDWP 等到
 * `VM.start_java_debugging` 才真正 bind。
 * @param port - 启动时定死的回环端口。
 * @returns `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:<port>,onjcmd=y`。
 */
export function onjcmdJdwpArg(port: number): string {
  return `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=${loopbackAddressOf(port)},onjcmd=y`
}

/**
 * 调试启动的 JDWP 参数：`suspend=y` 等调试器 attach，**不带** `onjcmd`。
 *
 * 调试会话本来就要在启动时连上，`onjcmd` 只会让 JVM 一直挂着等一条永远不会
 * 自动来的"开启"命令；所以这里是"直接监听 + 挂起"的经典形态。
 * @param port - 启动时定死的回环端口。
 * @returns `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:<port>`。
 */
export function debugJdwpArg(port: number): string {
  return `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=${loopbackAddressOf(port)}`
}
