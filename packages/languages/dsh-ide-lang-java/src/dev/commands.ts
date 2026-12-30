/**
 * **跑一条宿主命令**的窄面（从构建适配器的 classpath 组装里抽出的通用部分）。
 *
 * classpath 组装、编译、JDI 小工具（javac / jcmd）都只需要「按 argv 跑一条命令并
 * 收集输出」。它属于核心注入的通用能力（`DevRuntimeHost.runCommand`），与构建工具
 * 无关，所以放在 `dev/`：`dev/**` 可以自由使用，而构建适配器反向 import 这里。
 */
import type { DevCommandOptions, DevCommandResult, DevRuntimeHost } from '../contracts.js'

/**
 * 「跑一条命令」的窄面：`DevRuntimeHost`、JDI 小工具与构建工具适配器都满足。
 */
export type CommandHost = Pick<DevRuntimeHost, 'runCommand'>

/**
 * 跑一条命令并收集输出（经核心的 `DevRuntimeHost.runCommand`）。
 *
 * 不经过 shell（`argv` 原样交给 provider），所以路径里的空格、`&` 都不会被
 * 当成 shell 元字符。超时就 terminate（provider 会按 grace 升级到 KILL）。
 * @param host - 核心的通用能力面。
 * @param argv - 命令与参数。
 * @param cwd - 工作目录。
 * @param timeoutMs - 超时毫秒数。
 * @param env - 追加的环境变量。
 * @returns 退出码与输出。
 */
export async function runCommand(
  host: CommandHost,
  argv: readonly string[],
  cwd: string,
  timeoutMs: number,
  env?: Readonly<Record<string, string>>,
): Promise<DevCommandResult> {
  const options: DevCommandOptions = {
    cwd,
    timeoutMs,
    ...(env === undefined ? {} : { env }),
  }
  return host.runCommand(argv, options)
}
