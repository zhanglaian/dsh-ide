/**
 * 端口反查：从"受管进程范围"反查它监听的 TCP 端口。
 *
 * ★★ 这里和 §6.6 的设计稿不一样，原因是实测出来的：
 *
 * `SubprocessHandle` **没有 `pid` 字段**（`types.d.ts` 里只有
 * `stdin/stdout/stderr/control/collected/done/terminate/waitForExit`）。
 * 所以 `probePorts(ctx, pid)` 这个签名根本写不出来。
 *
 * 实测出来的替代方案：
 * 1. 启动时用一层 `sh -c 'echo DSH_PID=$$; exec "$@"'` 包住真实命令，
 *    从 stdout 第一行拿到**组长 pid**（`exec` 之后 pid 不变）。
 * 2. provider 会给每个 spawn 建一个**新进程组**（实测：`sh` pid 29947、
 *    pgid 也是 29947，与父进程的 pgid 不同），而 `mvn → 子 JVM` 全在这个组里。
 * 3. `lsof -nP -iTCP -sTCP:LISTEN -a -g <pgid>` 一次就能拿到整组监听的端口
 *    （实测输出里还会多一列 PGID）。
 *
 * **为什么不用 `-p <pid>`**：那只覆盖组长自己。`mvn spring-boot:run` 里真正
 * 监听端口的是它 fork 出来的 JVM，用 `-p` 会一条都查不到。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RunPort } from '../contract.js'

/**
 * 从 lsof 的 NAME 字段里取"绑定地址 + 端口"。
 *
 * 形态：`*:8081`、`127.0.0.1:8081`、`[::1]:3000`、`*:8081 (LISTEN)`。
 * 取**最后一个冒号**后面的数字 —— IPv6 地址里也有冒号，而 `[::1]` 的方括号
 * 正好把地址与端口分开（实测 lsof 的 `-F` 输出就是 `n[::1]:3000`）。
 *
 * ⚠️ 注册表改造后它只服务于**运行面板显示**（`source: 'probe'`）；
 * 注册表的端口来源在 `@zhangzhian/dsh-ide-ports`（输出/配置/命令行 + TCP 验证），
 * 与这里的 lsof 反查无关（注册表明确不采信 `probe` 结果）。
 * @param name - NAME 字段（可能带 ` (LISTEN)` 后缀）。
 * @returns 地址与端口；解析不出来时 undefined。
 */
export function parseListenAddress(name: string): { host: string; port: number } | undefined {
  const cleaned = name.replace(/\s*\(LISTEN\)\s*$/iu, '').trim()
  const index = cleaned.lastIndexOf(':')
  if (index < 0) return undefined
  const port = Number(cleaned.slice(index + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined
  return { host: cleaned.slice(0, index), port }
}

/** `lsof -F` 机器可读输出的解析结果。 */
interface LsofEntry {
  readonly pid: number
  readonly command: string
  /** 该进程监听的端口（可能多个）。 */
  readonly ports: number[]
}

/**
 * 从 `lsof -F pcn` 的输出里解析出 pid → 端口。
 *
 * 格式是每行一个字段，`p` = pid、`c` = command、`f` = fd、`n` = name：
 * ```
 * p30039
 * cnode
 * f12
 * n*:18099
 * ```
 * @param text - lsof 的 stdout。
 * @returns 每个进程及其监听端口。
 */
export function parseLsofFields(text: string): LsofEntry[] {
  const entries: LsofEntry[] = []
  let current: { pid: number; command: string; ports: number[] } | undefined
  for (const line of text.split('\n')) {
    if (line === '') continue
    const tag = line[0]
    const value = line.slice(1)
    if (tag === 'p') {
      if (current !== undefined) entries.push(current)
      const pid = Number(value)
      current = Number.isFinite(pid) ? { pid, command: '', ports: [] } : undefined
      continue
    }
    if (current === undefined) continue
    if (tag === 'c') {
      current.command = value
      continue
    }
    if (tag === 'n') {
      const port = portOfListenName(value)
      if (port !== undefined && !current.ports.includes(port)) current.ports.push(port)
    }
  }
  if (current !== undefined) entries.push(current)
  return entries.filter((entry) => entry.ports.length > 0)
}

/**
 * 从 lsof 的 NAME 列里取端口。
 *
 * 解析本身在本文件的 {@link parseListenAddress}（那边还要地址，因为规则标题/排查
 * 要区分 `*:` 与 `[::1]:`）；这里只取端口，是给"某条 run 自己监听了哪些端口"用的。
 * **不能**作为端口注册表的来源（契约要求：`probeGroupPorts` 的结果不许进注册表）。
 * @param name - NAME 字段。
 * @returns 端口号；解析不出来时 undefined。
 */
export function portOfListenName(name: string): number | undefined {
  return parseListenAddress(name)?.port
}

/**
 * 查一个进程组监听的端口。
 *
 * ⚠️ **lsof 无匹配时退出码是 1**（实测），不是错误。所以这里不能用
 * `subprocess` 的失败路径判断，只能看 stdout 有没有内容。
 * @param ctx - 带 subprocess 的上下文。
 * @param pgid - 进程组 id（= 组长 pid）。
 * @param signal - 取消信号。
 * @returns 已确认的端口列表（按端口号升序）。
 */
export async function probeGroupPorts(
  ctx: Context,
  pgid: number,
  signal?: AbortSignal,
): Promise<RunPort[]> {
  const argv = [
    'lsof',
    '-nP',
    '-iTCP',
    '-sTCP:LISTEN',
    '-a',
    '-g',
    String(pgid),
    '-F',
    'pcn',
  ]
  const handle = ctx.subprocess.spawn({
    argv,
    cwd: '/',
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 64 * 1024 },
      stderr: { maxBytes: 8 * 1024 },
    },
    graceMs: 2000,
    ...(signal === undefined ? {} : { signal }),
  })
  await handle.done.catch(() => undefined)
  const text = handle.collected.stdout?.readFrom(0).text ?? ''
  const ports: number[] = []
  for (const entry of parseLsofFields(text)) {
    for (const port of entry.ports) if (!ports.includes(port)) ports.push(port)
  }
  return ports.sort((a, b) => a - b).map((port) => ({
    port,
    url: `http://127.0.0.1:${String(port)}`,
    source: 'probe' as const,
  }))
}
