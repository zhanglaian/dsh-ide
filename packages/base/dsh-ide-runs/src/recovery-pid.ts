/**
 * 宿主重启后「有热更新状态、但盘上没 pid」的 run 的 **pid 反查**（票 13）。
 *
 * ## 为什么需要
 *
 * raw `java @argfile` 启动不套 `/bin/sh -c 'echo DSH_DEVTOOLS_PID=$$'` 这层 pid
 * 探测壳（Windows 上 java.exe 也不经 cmd），宿主拿不到组长 pid。后果不是"少一个
 * 字段"：宿主重启后 `recovery.ts` 无法确认进程身份，只能保守**清掉** `record.dev`
 * —— 用户丢掉的正是「这条 run 曾经开着热更新、进程还在跑」这个事实，`adopt` 也
 * 走不到。
 *
 * ## 反查规则（不猜）
 *
 * 语言插件手里有启动身份（主类 + 启动时定死的 JDWP 端口）。宿主落盘记录里同一
 * 份证据在 `record.entryPoint` 与 `record.dev.debugEndpoint?.port`，所以 runs 侧可以独立
 * 反查（不 import 语言插件，也不改 lang-java 包）：
 *
 * 1. `jcmd -l` → 解析 `pid + jvm 名`（`sun.tools.jcmd.JCmd` 自己的那条跳过）；
 * 2. 先按 **jvm 名 == 主类** 收窄候选（模块化启动是 `module/mainClass`，也认）；
 *    一个都对不上时退回全部候选（`jcmd -l` 对 jar / 未知启动方式只给名字）；
 * 3. 对候选项执行 `jcmd <pid> VM.command_line`；
 * 4. 输出里**同时**满足下面两条才算命中：
 *    - `java_command:` 行的参数里有一项**恰好等于**主类（不是子串 ——
 *      `com.shop.AB` 不能匹配 `com.shop.A`）；
 *    - `jvm_args:` 行里有 `address=127.0.0.1:<期望端口>`，且端口后面是分隔符
 *      （`50050` 不能匹配 `5005`；`0.0.0.0:5005` 也不算 —— 端口是按 run 唯一
 *      预留的回环地址）。
 *
 * **多个命中 = 不唯一**：返回 `ambiguous`，调用方继续保守清 dev（绝不猜一个 pid
 * 写回盘 —— 认错进程比丢状态更糟）。
 *
 * ## 失败降级
 *
 * - jcmd 候选（工具链 `java home/bin/jcmd` 优先，`jcmd`（PATH）兜底）全都跑不
 *   起来 → `unavailable`；
 * - 单条命令失败 / 超时 / 输出不认识 → 该候选不算命中，整体按 `not-found` 处理。
 *
 * 判定与真实命令分离：{@link lookupPid} 只接受注入的执行器，单测喂假输出
 * （`test/recovery-pid.test.mjs`），不需要真的起 JVM。
 *
 * ⚠️ 这里**不**用裸 TCP 连 JDWP 端口探活：JDWP 会把没有握手的连接当成失败的
 * 调试器（见 lang-java 的 `jdwp-attach-tool.ts` 文件头实测结论）。jcmd 是只读
 * 诊断命令，不会有这个副作用。
 */
import type { RunRecord } from './contract.js'

/**
 * 一次 jcmd 调用的结果。
 *
 * 形状对齐 `DevCommandResult`（`dev/host.ts` 的 `runDevCommand` 直接满足），但
 * 不 import 它 —— 本文件是纯逻辑，执行器由调用方注入。
 */
export interface JcmdResult {
  /** 退出码；`null` = 根本没跑起来（ENOENT 等）。 */
  readonly code: number | null
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
}

/**
 * 可注入的 jcmd 执行器。
 *
 * @param argv - 完整命令（`[jcmd, ...args]`）。
 * @param timeoutMs - 超时（超时由执行器负责 kill，并把 `timedOut` 标出来）。
 * @returns 命令结果；无法执行时 `code: null`（也可以直接抛，反查按"查不到"处理）。
 */
export type JcmdExecutor = (argv: readonly string[], timeoutMs: number) => Promise<JcmdResult>

/** `jcmd -l` 解析出来的一条 JVM。 */
export interface JvmProcess {
  readonly pid: number
  readonly name: string
}

/** 反查的输入：启动身份 + 按优先级排好的 jcmd 候选。 */
export interface PidLookupInput {
  /** 候选主类（`record.entryPoint`，FQCN）。 */
  readonly mainClass: string
  /** 期望的调试端口（`record.dev.debugEndpoint?.port`）。 */
  readonly debugPort: number
  /** jcmd 候选（工具链 `bin/jcmd` 在前，`jcmd`（PATH）在后）。 */
  readonly jcmdCandidates: readonly string[]
}

/** 反查结果。 */
export type PidLookupResult =
  /** 唯一命中：就是它。 */
  | { readonly kind: 'found'; readonly pid: number; readonly jcmd: string }
  /** 查不到（没有匹配的 JVM / 端口对不上 / jcmd 输出不认识）。 */
  | { readonly kind: 'not-found'; readonly reason: string }
  /** 多个命中：不猜。 */
  | { readonly kind: 'ambiguous'; readonly pids: readonly number[]; readonly reason: string }
  /** jcmd 本身不可用（没有 JDK / 执行失败 / 超时）。 */
  | { readonly kind: 'unavailable'; readonly reason: string }

/** 单条 jcmd 命令的默认超时。 */
export const DEFAULT_JCMD_TIMEOUT_MS = 10_000

/**
 * 一条 run 的 pid 反查（恢复 / 启动两条路径共用的接缝）。
 *
 * 返回 {@link PidLookupResult} 而不是 `number | undefined`：调用方要能把
 * "不唯一 / jcmd 不可用"的原因写进日志 —— 恢复流程里"为什么没接管"必须可查。
 */
export type PidLookup = (record: RunRecord) => Promise<PidLookupResult>

/**
 * 单次反查最多探测多少个 JVM（`jcmd -l` 退回全部候选时的护栏）。
 *
 * 正常同主类过滤后只剩一两个；退回全量时一台开发机通常也就几个 JVM。上限只是
 * 挡住"机器上跑了几十个 JVM"时恢复流程被拖到分钟级。
 */
export const MAX_PID_PROBES = 32

/** 反查选项。 */
export interface PidLookupOptions {
  /** 单条命令超时（缺省 {@link DEFAULT_JCMD_TIMEOUT_MS}）。 */
  readonly timeoutMs?: number
}

/** 从记录里取反查证据的选项。 */
export interface PidLookupEvidenceOptions {
  /** 平台（决定 `jcmd.exe` / `jcmd`，测试可注入）。 */
  readonly platform?: NodeJS.Platform
  /**
   * 工具链解析出的 java（启动路径用：`record.argv[0]` 缺失 / 不是 java 时的第二
   * 优先来源；恢复路径拿不到工作区，省略）。
   */
  readonly java?: string | undefined
}

/**
 * 解析 `jcmd -l` 的输出。
 *
 * 实际格式（Windows JDK 21 实测）：
 * ```
 * 214272 cn.iocoder.yudao.server.YudaoServerApplication
 * 250260 jdk.jcmd/sun.tools.jcmd.JCmd -l
 * ```
 * 第一列 pid，其余是 jvm 名（模块化启动是 `module/mainClass`）。**跳过 jcmd 自己
 * 那条**（它每次都会出现在列表里，白跑一次 `VM.command_line` 还多一次误判面）。
 *
 * @param output - `jcmd -l` 的标准输出。
 * @returns 解析出来的 JVM（按输出顺序；非法行 / 重复 pid 忽略）。
 */
export function parseJcmdList(output: string): JvmProcess[] {
  const processes: JvmProcess[] = []
  const seen = new Set<number>()
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\S.*?)\s*$/u.exec(line)
    if (match?.[1] === undefined || match[2] === undefined) continue
    const pid = Number(match[1])
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue
    const name = match[2].trim()
    if (name === '' || isJcmdItself(name)) continue
    seen.add(pid)
    processes.push({ pid, name })
  }
  return processes
}

/**
 * 这条 `jcmd -l` 名字是不是 jcmd 自己的进程。
 * @param name - jvm 名。
 * @returns 是 jcmd 自己（含模块化写法 `jdk.jcmd/sun.tools.jcmd.JCmd`）时 true。
 */
function isJcmdItself(name: string): boolean {
  return /sun\.tools\.jcmd\.JCmd\b/u.test(name)
}

/**
 * `jcmd -l` 的 jvm 名是否就是这条 run 的主类。
 * @param name - jvm 名（可能是 `module/mainClass`）。
 * @param mainClass - 记录里的主类。
 * @returns 主类一致时 true。
 */
export function sameMainClass(name: string, mainClass: string): boolean {
  const first = name.split(/\s+/u)[0] ?? ''
  return first === mainClass || first.endsWith(`/${mainClass}`)
}

/**
 * `jcmd <pid> VM.command_line` 的输出是否**同时**证明"主类 + JDWP 端口"都对上。
 *
 * 两道证据必须都在，且必须来自 `VM.command_line` 的**正常输出**（有 `<pid>:` 头、
 * 有 `java_command:` / `jvm_args:` 行）：错误信息里也可能同时出现主类名和端口
 * 字面量（比如某个报错把命令行原样回显），不能拿它当命中。
 *
 * @param output - `VM.command_line` 的 stdout + stderr。
 * @param pid - 被查询的 pid（校验输出头，证明 jcmd 真的读到了这个进程）。
 * @param mainClass - 期望主类。
 * @param debugPort - 期望调试端口。
 * @returns 命中时 true。
 */
export function commandLineMatches(output: string, pid: number, mainClass: string, debugPort: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  // 输出头 `<pid>:` —— jcmd 对不存在的进程不会输出这行（只有错误文本）。
  if (!new RegExp(`^\\s*${String(pid)}:\\s*$`, 'mu').test(output)) return false
  const command = /^\s*java_command:\s*(.*)$/mu.exec(output)?.[1] ?? ''
  const argumentsList = command.split(/\s+/u).filter((token) => token !== '')
  // 必须是"某一项参数恰好是主类"：子串匹配会让 com.shop.AB 冒充 com.shop.A。
  if (!argumentsList.includes(mainClass)) return false
  const jvmArgs = /^\s*jvm_args:\s*(.*)$/mu.exec(output)?.[1] ?? ''
  if (jvmArgs === '') return false
  return jdwpAddressPortMatches(jvmArgs, debugPort)
}

/**
 * `jvm_args` 里有没有 `address=127.0.0.1:<port>`（端口后必须是分隔符）。
 * @param jvmArgs - `jvm_args:` 那一行的内容。
 * @param port - 期望端口。
 * @returns 有精确的地址标记时 true。
 */
function jdwpAddressPortMatches(jvmArgs: string, port: number): boolean {
  const marker = `address=127.0.0.1:${String(port)}`
  let from = 0
  for (;;) {
    const at = jvmArgs.indexOf(marker, from)
    if (at < 0) return false
    const next = jvmArgs.charAt(at + marker.length)
    // 行尾或分隔符才算这个端口：`…:50050` / `…:50051` 不能算 :5005。
    if (next === '' || /[\s,]/u.test(next)) return true
    from = at + marker.length
  }
}

/**
 * 由 java 路径推出 jcmd 候选（**工具链优先，PATH 兜底**）。
 *
 * `java home/bin/jcmd` 与启动时真正用的 JDK 同源（端口 / 诊断命令版本一致），
 * 所以排第一；`record.argv[0]` 是 raw 启动时的 java 绝对路径，恢复路径拿它当
 * 工具链证据。拿不到可推导路径时只剩 PATH 上的 `jcmd`。
 *
 * @param javas - 候选 java 路径（按优先级；可以是 undefined / 命令名）。
 * @param platform - 平台（决定 `jcmd.exe` / `jcmd`）。
 * @returns 去重后的 jcmd 候选（至少含 PATH 上的 `jcmd`）。
 */
export function jcmdCandidatesOf(
  javas: readonly (string | undefined)[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const exe = platform === 'win32' ? 'jcmd.exe' : 'jcmd'
  const candidates: string[] = []
  for (const raw of javas) {
    const java = raw?.trim() ?? ''
    if (java === '') continue
    // 只有真的指向 java 可执行文件时，同目录的 jcmd 才可信。
    if (!/[\\/]/u.test(java)) continue
    const cut = Math.max(java.lastIndexOf('/'), java.lastIndexOf('\\'))
    if (cut <= 0) continue
    const base = java.slice(cut + 1).toLowerCase()
    if (base !== 'java' && base !== 'java.exe') continue
    // 用**输入里的**分隔符风格拼，不经过 path.*：同一份候选列表在 Linux 路径的
    // 单测（在 Windows 上跑）里也能保持 `/…/jcmd` 的形状。
    const separator = java.includes('\\') ? '\\' : '/'
    candidates.push(`${java.slice(0, cut)}${separator}${exe}`)
  }
  // PATH 兜底：executor（子进程 / cmd.exe）自己会按 PATH 解析命令名。
  candidates.push('jcmd')
  return [...new Set(candidates)]
}

/**
 * 从 run 记录里取反查输入（拿不到完整证据时返回 undefined → 调用方按"查不到"）。
 *
 * 证据就是语言插件启动时写进 `record.dev` 的那两样：主类 + JDWP 端口。两者缺一
 * 都不反查 —— 只凭主类去猜 pid 不唯一（同一主类的多个 run 是常态）。
 *
 * @param record - run 记录（至少 `entryPoint` / `argv` / `dev`）。
 * @param options - 平台与备选 java。
 * @returns 反查输入；证据不足时 undefined。
 */
export function pidLookupInputOf(
  record: Pick<RunRecord, 'entryPoint' | 'argv' | 'dev'>,
  options: PidLookupEvidenceOptions = {},
): PidLookupInput | undefined {
  const mainClass = record.entryPoint?.trim() ?? ''
  if (mainClass === '') return undefined
  const debugPort = record.dev?.debugEndpoint?.port
  if (debugPort === undefined || !Number.isInteger(debugPort) || debugPort < 1 || debugPort > 65_535) return undefined
  const platform = options.platform ?? process.platform
  // raw 启动的 argv[0] 就是启动用的 java；工具链 java 作第二优先（同源双保险）。
  return {
    mainClass,
    debugPort,
    jcmdCandidates: jcmdCandidatesOf([record.argv[0], options.java], platform),
  }
}

/**
 * 反查某条 run 的 pid：`jcmd -l` → `jcmd <pid> VM.command_line` → 双证据匹配。
 *
 * 任一步失败都降级成 `not-found` / `unavailable`（**不抛**），调用方据此保守处理。
 *
 * @param input - 启动身份 + jcmd 候选。
 * @param execute - jcmd 执行器（生产用 `runDevCommand`，测试用假输出）。
 * @param options - 超时等。
 * @returns 反查结果。
 */
export async function lookupPid(
  input: PidLookupInput,
  execute: JcmdExecutor,
  options: PidLookupOptions = {},
): Promise<PidLookupResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_JCMD_TIMEOUT_MS
  const mainClass = input.mainClass.trim()
  if (mainClass === '') return { kind: 'not-found', reason: 'the run has no main class, so its JVM cannot be identified' }
  if (!Number.isInteger(input.debugPort) || input.debugPort < 1 || input.debugPort > 65_535) {
    return { kind: 'not-found', reason: `debug port ${String(input.debugPort)} is not a valid TCP port` }
  }
  const candidates = [...new Set(input.jcmdCandidates.map((candidate) => candidate.trim()).filter((candidate) => candidate !== ''))]
  if (candidates.length === 0) return { kind: 'unavailable', reason: 'no jcmd candidate is available' }

  let lastFailure = 'jcmd is unavailable'
  for (const jcmd of candidates) {
    const listed = await tryRun(execute, [jcmd, '-l'], timeoutMs)
    if (listed === undefined) {
      lastFailure = `${jcmd} could not be executed`
      continue
    }
    if (listed.code !== 0) {
      lastFailure = `${jcmd} -l failed (exit code ${String(listed.code)})${listed.timedOut ? ' after the timeout' : ''}`
      continue
    }
    const jvms = parseJcmdList(listed.out)
    if (jvms.length === 0) return { kind: 'not-found', reason: 'jcmd -l reported no running JVMs' }

    const sameMain = jvms.filter((jvm) => sameMainClass(jvm.name, mainClass))
    // 同主类收窄；一个都对不上（jar / 未知启动方式）才退回全部候选 —— 反正
    // command_line 的双证据还会再验一遍，退回全量不会带来误判，只是多花几次调用。
    const pool = (sameMain.length > 0 ? sameMain : jvms).slice(0, MAX_PID_PROBES)
    const hits: number[] = []
    for (const jvm of pool) {
      const line = await tryRun(execute, [jcmd, String(jvm.pid), 'VM.command_line'], timeoutMs)
      // 单条失败/超时 = 这个候选不算命中（进程可能刚好退了，不该拖垮整次反查）。
      if (line === undefined || line.timedOut) continue
      if (line.code !== null && line.code !== 0) continue
      if (commandLineMatches(`${line.out}\n${line.err}`, jvm.pid, mainClass, input.debugPort)) hits.push(jvm.pid)
    }
    if (hits.length === 0) {
      return {
        kind: 'not-found',
        reason: `no JVM has main class ${mainClass} with address=127.0.0.1:${String(input.debugPort)} in its command line`,
      }
    }
    if (hits.length > 1) {
      const pids = [...hits].sort((a, b) => a - b)
      return {
        kind: 'ambiguous',
        pids,
        reason: `${String(pids.length)} JVMs (pids ${pids.join(', ')}) match main class ${mainClass} on port ${String(input.debugPort)}; refusing to guess which one this run is`,
      }
    }
    const pid = hits[0]
    if (pid === undefined) return { kind: 'not-found', reason: 'the pid could not be read from the matched command line' }
    return { kind: 'found', pid, jcmd }
  }
  return { kind: 'unavailable', reason: lastFailure }
}

/**
 * 跑一条 jcmd 命令；执行器抛错按"跑不起来"处理（返回 undefined）。
 * @param execute - 执行器。
 * @param argv - 完整命令。
 * @param timeoutMs - 超时。
 * @returns 命令结果；执行器抛错时 undefined。
 */
async function tryRun(execute: JcmdExecutor, argv: readonly string[], timeoutMs: number): Promise<JcmdResult | undefined> {
  try {
    return await execute(argv, timeoutMs)
  } catch {
    return undefined
  }
}
