/**
 * **命令行的可复制展示**（run-failure-and-diagnostics 票 08；spec §4.2 / §4.5）。
 *
 * ## 为什么要有它
 *
 * 同一个 argv 在仓库里被拼成「可复制命令」的地方不止一处：启动前编译的日志块
 * （`compileCommandLabel`）、失败事实的命令块（`RunFailure.command.label` 兜底）、
 * 外部检查的展示命令（tsc 那类）、构建工具自己记的 `command=` 行。之前各写各的：
 * 有的按空白 / 引号加引号，有的裸 `argv.join(' ')` —— 用户在控制台看到的命令与
 * 点「复制命令」拿到的字符串会不一致，带空格的参数复制出去直接是错的。
 *
 * 所以归一成一个纯函数：**加引号的判据、超长截断的界**都只有这一份。它是
 * 「展示形态」，不是 shell 转义（不做 `$` / 反引号转义）—— 目的是让人能读懂、
 * 能粘到终端里自查，不是替用户执行。
 *
 * 纯函数、零依赖：shared / 宿主 / 客户端 / 语言插件都可以 import。
 */

/**
 * 命令行展示的最大长度。
 *
 * 与运行实例失败信息的命令行截断同口径（1200）：正常命令远小于它；超长时截中间、
 * 留两头（用户既能看到怎么开始的、也能看到跑的是什么目标）。
 */
export const COMMAND_LABEL_MAX_CHARS = 1_200

/**
 * 把一个 argv 拼成**可复制的一行命令**。
 *
 * 规则：含空白 / 单引号 / 双引号的参数加双引号；总长超过
 * {@link COMMAND_LABEL_MAX_CHARS} 时截中间留两头。
 *
 * @param argv - 命令与参数（展示形态；调用方可先把不可复制的绝对路径归一）。
 * @returns 可粘贴到终端里自查的一行。
 */
export function commandLabelOf(argv: readonly string[]): string {
  const raw = argv.map((part) => (/[\s'"]/u.test(part) ? `"${part}"` : part)).join(' ')
  if (raw.length <= COMMAND_LABEL_MAX_CHARS) return raw
  const half = Math.floor((COMMAND_LABEL_MAX_CHARS - ' … '.length) / 2)
  return `${raw.slice(0, half)} … ${raw.slice(raw.length - half)}`
}

/**
 * 从命令行参数里认**显式写出的**端口（`command-line` 来源的唯一实现）。
 *
 * 支持：
 * - `--port 3000` / `--port=3000`；
 * - `-p 8080`；
 * - `--addr :9000` / `--addr=:9000`（`--addr=9000` 也认）；
 * - Spring 的 `--server.port=8080`；
 * - JVM 的 `-Dserver.port=8080`。
 *
 * **不猜默认值**：只认这些参数，`java -jar app.jar` 不会变成 8080。端口值必须是
 * 1..65535 的纯十进制整数；`8080x` / `1e3` / `0` / `70000` 一律丢弃 —— 否则
 * 命令行里的普通数字会被当成端口，给没起的服务建转发规则。
 *
 * @param argv - 命令行参数（含程序名也无所谓）。
 * @returns 去重后的端口（按出现顺序）。
 */
export function parseCommandLinePorts(argv: readonly string[]): number[] {
  const ports: number[] = []
  const add = (value: string | undefined): void => {
    if (value === undefined) return
    const match = /^(\d{1,5})$/u.exec(value)
    if (match === null) return
    const port = Number(match[1])
    if (port < 1 || port > 65535 || ports.includes(port)) return
    ports.push(port)
  }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === undefined) continue
    // 下一参数形态：允许 `--addr :9000` 这种冒号写法。
    const next = (): string | undefined => argv[index + 1]?.replace(/^:/u, '')
    const form = /^(?:--(?:port|addr)|--server\.port|-Dserver\.port)=:?(\d{1,5})$/u.exec(token)
    if (form !== null) {
      add(form[1])
      continue
    }
    if (token === '--port' || token === '-p' || token === '--addr' || token === '-addr') {
      add(next())
    }
  }
  return ports
}
