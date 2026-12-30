/**
 * 子进程 argv 的**平台适配**（host 侧纯函数）。
 *
 * ## 为什么需要这一层
 *
 * `ctx.subprocess.spawn()` 最终落到 Node 的 `child_process.spawn(shell:false)`，
 * 也就是 Windows 的 `CreateProcess` —— 它**不会**按 `PATHEXT` 找 `.cmd`：
 *
 * - `spawn('mvn')` → 子进程起不来，报 `spawn mvn ENOENT`；
 * - `spawn('mvn.cmd')` 更糟：Node 在 Windows 上直接同步抛 `EINVAL`。
 *
 * 而 Maven 在 Windows 上就是 `mvn.cmd`，npm / pnpm / gradlew 也都是 `.cmd`。
 * 于是"在终端里明明能跑"的命令，插件一 `spawn` 就失败。
 *
 * 解法：非 `.exe` 的命令统一包一层 `cmd.exe /d /s /c`，由 cmd 按 `PATH` +
 * `PATHEXT` 解析；`.exe` 保持原样 —— 少一层 cmd，进程树更干净，
 * 退出码/信号也还是真实进程的。
 *
 * ## ⚠️ 为什么按 token 摊开，而不是拼一个字符串
 *
 * Node 在 Windows 上会给参数加 `\"` 转义，而 `cmd.exe` 不认反斜杠转义。
 * 把整条命令拼成一个带引号的参数，实测会变成
 * `'"xxx -q ..."' 不是内部或外部命令`。按 token 摆开时，Node 只给真正含空格的
 * 参数加引号，cmd 反而能正确处理。
 *
 * 与 `dsh-ide-runs` 的 run 启动（`instance.ts` 的 `wrapArgv`）同源；
 * 那边还有 POSIX 的 `echo $$` 进程组包装，Windows 分支就复用这里。
 */

/**
 * 当前宿主平台（等价于 `process.platform`，但不引 Node 类型）。
 *
 * 这个模块也会被客户端 tsconfig 带到（shared 的子模块），那里没有
 * `@types/node`；用一次结构化读把 Node 全局闭包在类型之外。
 * @returns `'win32'` / `'darwin'` / `'linux'` …
 */
function hostPlatform(): string {
  const globals = globalThis as { process?: { platform?: string } }
  return globals.process?.platform ?? 'linux'
}

/** 取 `ComSpec`（cmd 的绝对路径）；取不到就退回 `cmd.exe`（PATH 里有）。 */
function comspecOf(): string {
  const globals = globalThis as { process?: { env?: Readonly<Record<string, string | undefined>> } }
  return globals.process?.env?.ComSpec ?? 'cmd.exe'
}

/**
 * 把 argv 适配成当前平台能直接 `spawn` 的形状。
 *
 * - Windows：非 `.exe` 的命令包进 `cmd.exe /d /s /c`；
 * - 其它平台：原样返回一份拷贝。
 *
 * @param argv - 原始命令与参数（`argv[0]` 是命令）。
 * @param platform - 目标平台（默认宿主；测试可显式传）。
 * @returns 可直接交给 `ctx.subprocess.spawn()` 的 argv。
 */
export function windowsCommandArgv(argv: readonly string[], platform: string = hostPlatform()): string[] {
  if (platform !== 'win32') return [...argv]
  const command = argv[0]
  if (command === undefined) return []
  if (/\.exe$/iu.test(command)) return [...argv]
  return [comspecOf(), '/d', '/s', '/c', command, ...argv.slice(1)]
}
