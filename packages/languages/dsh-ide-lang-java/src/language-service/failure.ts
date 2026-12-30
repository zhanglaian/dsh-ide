/**
 * jdtls **起不来**时，说明到底为什么（按它自己的日志分类，不按退出码猜）。
 * 0.7 票 03：整份从 core `runs/src/lsp/failure.ts` 搬进 Java 语言插件。
 *
 * ## 为什么要读 Eclipse 的日志
 *
 * 进程退出时 stderr 的**最后一行**通常什么也没说 —— jdtls 启动时第一件事是
 * `java.util.logging` 的 SPI 注册，那行 `Registered provider …
 * LogbackServiceProvider …` 永远是最后一行，哪怕真正死因是别的。2026-11-20 的
 * 真机案例：退出码 13，stderr 只有这行无害日志，而 `.metadata/.log` 里写着
 * `ObjectNotFoundException` —— 索引里的旧资源树引用了已被构建工具删掉的文件，
 * Eclipse 打不开工作区，随后 `org.eclipse.jdt.core` / `org.eclipse.jdt.ls.core`
 * 连锁启动失败，启动器以 13 退出。
 *
 * 早期版本只凭 `exitCode === 13` 就断言"最新快照要 JDK 25，去装 JDK 25"：
 * 那条建议是**猜的**，把用户引到了完全错误的方向（同一个安装包在 JDK 21 上
 * 明明起得来）。所以这里改成：**先读日志，再下结论**；判不出来就说判不出来，
 * 并把日志路径给出去。
 *
 * ## 判据从哪来
 *
 * Eclipse 的 `.log` 是 `!ENTRY <bundle> <severity> <code> <time>` +
 * `!MESSAGE …` + `!STACK …` 的块结构，severity 4 = 错误、2 = 警告。只把
 * **错误级**的块当死因：`org.eclipse.jdt.core.javac` 那个片段要 Java 25 的警告
 * 是常态（JDK 21 上照样跑），拿它当死因就又回到"让用户白装 JDK"的老路上。
 */
import { open } from 'node:fs/promises'

/** 判出来的失败类别。 */
export type JdtlsFailureKind =
  /** 工作区索引（`.metadata`）坏了：旧资源树引用了已经不存在的文件。**可以自动重建**。 */
  | 'stale-index'
  /** 这个 jdtls 构建要求的 Java 版本比当前工具链高（错误级 `osgi.ee` 不满足）。 */
  | 'jdk-too-old'
  /** 堆不够（日志里 `OutOfMemoryError`）。 */
  | 'out-of-memory'
  /** 判不出来：把最后一行有信息量的话 + 日志路径交出去。 */
  | 'unknown'

/** 一次退出（或起不来）的结论。 */
export interface JdtlsExitReport {
  readonly kind: JdtlsFailureKind
  /** 病因（一句话，不带"下一步"）。 */
  readonly cause: string
  /** 下一步（一句话）。 */
  readonly nextStep: string
  /** 给 UI 看的整句：`jdtls exited (code 13): <cause>. <nextStep>`。 */
  readonly message: string
  /** true = 重建索引有机会救回来（调用方据此隔离 `.metadata` 并重启一次）。 */
  readonly resetIndex: boolean
  /** Eclipse 日志路径（判出来了就有）。 */
  readonly logPath?: string
}

/** 一次退出的原始输入。 */
export interface JdtlsExitInput {
  readonly exitCode?: number | null | undefined
  readonly stderrTail: string
  readonly stdoutTail: string
  /** `<dataDir>/.metadata/.log` 的尾部（读不到就不传）。 */
  readonly logText?: string | undefined
  readonly logPath?: string | undefined
  /** 当前工具链的 Java 主版本（`21`）；判不出来就不传。 */
  readonly jdkMajor?: number | undefined
}

/** 进程启动失败时 stderr 里那些**永远都在**、但什么也没说的行。 */
const NOISE_LINES: readonly RegExp[] = [
  /^WARNING: Using incubator modules/iu,
  // 可能带 JUL 的级别前缀（`信息: ` / `INFO: `），所以不锚行首
  /Registered provider .+ of service .+ in bundle /iu,
  /^SLF4J:/iu,
  // JUL 的头部行：`11月 20, 2026 9:19:59 上午 org.apache.aries.spifly.BaseActivator log`
  /java\.util\.logging|\.spifly\./iu,
  // 光秃秃的日志路径：Eclipse 把 `See the log file` 和路径分两行写，后半行
  // 本身不含任何信息（把它当"最后一行有信息量的话"只会复述一遍路径）
  /^(?:[A-Za-z]:)?[\\/].*\.log\.?$/iu,
]

/**
 * 从 stderr / stdout 尾部挑**最后一行有信息量**的话。
 * @param text - 原始尾部。
 * @returns 一句话；全是噪声时 undefined。
 */
export function lastMeaningfulLine(text: string): string | undefined {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .filter((line) => !NOISE_LINES.some((pattern) => pattern.test(line)))
    .filter((line) => !/^An error has occurred\. See the log file/iu.test(line))
  return lines.at(-1)
}

/**
 * 从 stdout 里取 Eclipse 日志路径（`An error has occurred. See the log file <path>`）。
 *
 * 取到行尾而不是第一个空格：Windows 上日志路径常带空格（`C:\Program Files\…`）。
 * @param stdoutTail - stdout 尾部。
 * @returns 路径；没有时 undefined。
 */
export function eclipseLogPathOf(stdoutTail: string): string | undefined {
  const match = /See the log file\s+(.+?)\s*$/imu.exec(stdoutTail)
  // Eclipse 的句子以句号收尾（`….log.`），路径本身不该带它
  return match?.[1]?.replace(/[.。]+$/u, '')
}

/** Eclipse 日志里的一个 `!ENTRY` 块（只留判据要用的部分）。 */
interface LogBlock {
  readonly bundle: string
  readonly severity: number
  readonly text: string
}

/**
 * 把 Eclipse 的 `.log` 切成块。
 * @param logText - 日志文本（尾部即可）。
 * @returns 块列表（顺序保留）。
 */
export function parseEclipseLog(logText: string): readonly LogBlock[] {
  const blocks: LogBlock[] = []
  let current: { bundle: string; severity: number; lines: string[] } | undefined
  for (const line of logText.split('\n')) {
    const header = /^!ENTRY (.+?) (\d+) \d+ /u.exec(line)
    if (header !== null) {
      if (current !== undefined) blocks.push({ bundle: current.bundle, severity: current.severity, text: current.lines.join('\n') })
      current = { bundle: header[1] ?? '', severity: Number(header[2] ?? 0), lines: [] }
      continue
    }
    current?.lines.push(line)
  }
  if (current !== undefined) blocks.push({ bundle: current.bundle, severity: current.severity, text: current.lines.join('\n') })
  return blocks
}

/**
 * 从日志里挑一条"最像死因"的 `Caused by:` / `!MESSAGE`。
 * @param block - 错误级块。
 * @returns 一句话。
 */
function reasonOf(block: LogBlock): string {
  const causedBy = [...block.text.matchAll(/^Caused by: (.+)$/gmu)].map((match) => (match[1] ?? '').trim())
  const message = /^!MESSAGE (.+)$/mu.exec(block.text)?.[1]?.trim()
  return causedBy.at(-1) ?? message ?? block.bundle
}

/**
 * 日志里那条"索引坏了"的证据（`Tree element '…' not found` 之类）。
 * @param blocks - 全部块。
 * @returns 证据一句话；没有时 undefined。
 */
function staleIndexEvidence(blocks: readonly LogBlock[]): string | undefined {
  const texts = blocks.map((block) => block.text).join('\n')
  const missing = /ObjectNotFoundException: (?:Tree element )?'?([^'\n]+)'? not found/u.exec(texts)
  if (missing !== null) {
    const element = (missing[1] ?? '').trim()
    const shown = element.length > 120 ? `…${element.slice(-117)}` : element
    return `its workspace index is stale: Eclipse cannot restore the saved file tree ("${shown}" is no longer on disk — typically a deleted target/ folder or a build clean)`
  }
  if (/SaveManager\.(?:restore|startup)/u.test(texts) || /automatically activating bundle org\.eclipse\.core\.resources/u.test(texts)) {
    return 'its workspace index is stale: Eclipse could not open the saved workspace (a file recorded in the index no longer exists)'
  }
  return undefined
}

/**
 * 日志里"这个构建要的 Java 比当前工具链新"的证据。
 *
 * 只看**错误级**块：`org.eclipse.jdt.core.javac` 片段要 Java 25 是警告级，
 * 不影响启动（JDK 21 上 jdtls 照样跑），拿它当死因会误导用户。
 * @param blocks - 全部块。
 * @returns 要求的 Java 主版本；没有时 undefined。
 */
function requiredJavaOf(blocks: readonly LogBlock[]): number | undefined {
  for (const block of blocks) {
    if (block.severity < 4) continue
    const unresolved = /Could not resolve module: (org\.eclipse\.jdt\.ls\.core|org\.eclipse\.jdt\.core)\b/u.test(block.text)
    if (!unresolved) continue
    const version = /osgi\.ee;[^\n]*?version=(\d+)/u.exec(block.text)?.[1]
    const major = Number(version ?? Number.NaN)
    if (Number.isInteger(major)) return major
  }
  return undefined
}

/**
 * 归类一次退出。
 *
 * @param input - 退出码、两个 tail、日志尾部与当前 JDK。
 * @returns 结论（含"下一步"与可否重建索引）。
 */
export function classifyJdtlsExit(input: JdtlsExitInput): JdtlsExitReport {
  const { exitCode, logText, jdkMajor } = input
  // jdtls 自己会在 stdout 里给日志路径（`See the log file …`）；调用方没传就取它
  const logPath = input.logPath ?? eclipseLogPathOf(input.stdoutTail)
  const blocks = logText === undefined ? [] : parseEclipseLog(logText)
  const withLog = logPath === undefined ? {} : { logPath }
  const code = String(exitCode ?? '?')

  const required = requiredJavaOf(blocks)
  if (required !== undefined) {
    const current = jdkMajor === undefined ? 'the selected toolchain' : `Java ${String(jdkMajor)}`
    const cause = `this jdtls build needs Java ${String(required)} but ${current} is selected`
    const nextStep =
      'pick a newer JDK in the toolchain selector (Settings → Developer tools → Toolchains), or install an older jdtls snapshot built for this JDK'
    return { kind: 'jdk-too-old', cause, nextStep, message: `jdtls exited (code ${code}): ${cause}. ${nextStep}`, resetIndex: false, ...withLog }
  }

  if (/OutOfMemoryError/u.test(logText ?? '')) {
    const cause = 'it ran out of memory'
    const nextStep = 'raise the jdtls heap limit (2G+ for large repositories) and reopen the file'
    return { kind: 'out-of-memory', cause, nextStep, message: `jdtls exited (code ${code}): ${cause}. ${nextStep}`, resetIndex: false, ...withLog }
  }

  const stale = staleIndexEvidence(blocks)
  if (stale !== undefined) {
    return {
      kind: 'stale-index',
      cause: stale,
      nextStep: 'reopen the file: the stale index is quarantined and rebuilt automatically on the next start',
      message: `jdtls exited (code ${code}): ${stale}. The index is rebuilt automatically on the next start (reopen the file).`,
      resetIndex: true,
      ...withLog,
    }
  }

  const lastLine = lastMeaningfulLine(input.stderrTail) ?? lastMeaningfulLine(input.stdoutTail)
  const cause = lastLine === undefined ? 'it exited before it could answer initialize' : lastLine.replace(/[.。]+$/u, '')
  const nextStep =
    logPath === undefined
      ? 'check the jdtls setup in the devtools settings and the log under its -data folder'
      : `see ${logPath} for the stack trace`
  return {
    kind: 'unknown',
    cause,
    nextStep,
    message: `jdtls exited (code ${code}): ${cause} — ${nextStep}`,
    resetIndex: false,
    ...withLog,
  }
}

/**
 * 退出 → 一句可读说明（`classifyJdtlsExit` 的薄壳，给只拿到 tail 的调用方）。
 *
 * @param exitCode - 退出码。
 * @param stderrTail - stderr 尾部。
 * @param stdoutTail - stdout 尾部（jdtls 的启动错误有时写在这里）。
 * @param extra - 日志尾部 / 日志路径 / 当前 JDK（可选）。
 * @returns 一句话说明。
 */
export function failureOfExit(
  exitCode: number | null | undefined,
  stderrTail: string,
  stdoutTail: string,
  extra?: { readonly logText?: string | undefined; readonly logPath?: string | undefined; readonly jdkMajor?: number | undefined },
): string {
  return classifyJdtlsExit({ exitCode, stderrTail, stdoutTail, ...extra }).message
}

/**
 * 隔离坏索引时给 `.metadata` 起的备份名。
 *
 * 放在同目录、同卷：目录改名是 O(1)，不需要搬 300–400MB；名字带上时间戳，
 * 出了事还能拿回旧索引看看到底坏在哪。
 * @param dataDir - jdtls 的 `-data` 目录。
 * @param now - 当前时间（毫秒）。
 * @returns 备份目录的绝对路径。
 */
export function indexBackupPath(dataDir: string, now: number): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/gu, '').replace(/\..+$/u, '').replace('T', '-')
  return `${dataDir.replace(/[/\\]+$/u, '')}/.metadata.broken-${stamp}`
}

/**
 * 文本尾部解码：先按 UTF-8（strict），失败再按中文 Windows 的代码页兜底。
 *
 * 0.6 core 用的是 `lsp/decoder.ts` 的 `decodeOutput`；语言插件不 import 核心
 * 实现，所以这里保留同一判据的最小版本（Eclipse 日志绝大多数是 UTF-8/ASCII，
 * 兜底只为不出现 `��`）。
 * @param bytes - 原始字节。
 * @returns 文本。
 */
function decodeTailText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes)
    } catch {
      return Buffer.from(bytes).toString('latin1')
    }
  }
}

/**
 * 读文件尾部（日志可能几 MB，只要最后一段）。
 *
 * @param path - 文件路径。
 * @param maxBytes - 最多读多少字节。
 * @returns 文本；读不到（没这个文件 / 没权限）时 undefined。
 */
export async function readFileTail(path: string, maxBytes = 65_536): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(path, 'r')
    const info = await handle.stat()
    const start = Math.max(0, info.size - maxBytes)
    const length = Math.min(maxBytes, info.size)
    if (length <= 0) return ''
    const buffer = Buffer.alloc(length)
    const read = await handle.read(buffer, 0, length, start)
    return decodeTailText(buffer.subarray(0, read.bytesRead))
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * 最近的 jdtls 会话日志里是否有 **Buildship 激活死锁**的证据。
 *
 * 典型形态：`Unable to acquire the state change lock ... org.eclipse.buildship.core`
 * 或 `timed out waiting (30000ms) ... to finish starting bundle "org.eclipse.buildship.core"`。
 * 只看最后一个 `!SESSION` 之后的文本：旧会话的同一条证据不能让新会话的无关超时
 * 被误判成可清理。日志格式见 `parseEclipseLog`。
 *
 * @param logText - `.metadata/.log` 的文本（可以带旧会话头部）。
 * @returns 最后一个会话里有 Buildship 锁死锁证据时 true。
 */
export function hasBuildshipActivationDeadlock(logText: string): boolean {
  const sessionStart = logText.lastIndexOf('!SESSION ')
  const sessionText = sessionStart >= 0 ? logText.slice(sessionStart) : logText
  return (
    /Unable to acquire the state change lock for the module:[^\n]*org\.eclipse\.buildship\.core/u.test(sessionText) ||
    /timed out waiting \(\d+ms\) for thread [^\n]* to finish starting bundle "org\.eclipse\.buildship\.core/u.test(
      sessionText,
    )
  )
}
