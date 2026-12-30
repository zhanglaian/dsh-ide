/**
 * 终端输出里的端口识别 + 上报（客户端半身；契约 §4 `terminal-output`）。
 *
 * ## 为什么是"扫文本"而不是解析 PTY 协议
 *
 * 服务启动时打印地址是最朴素也最稳的信号：`Local: http://localhost:5173/`、
 * `Tomcat started on port 8081`、`listening on 0.0.0.0:3000`。这些行就在
 * xterm 的字节流里，扫一遍正则几乎零成本，而且**不需要知道进程是什么**。
 *
 * ## 三条纪律
 *
 * 1. **纯函数**：`scanPorts(text)` 不碰 DOM / 网络 / 时间，单测喂文本即可；
 * 2. **上限**：单帧只扫尾部 8KB、每次最多 5 个候选 —— 病态输出（`yes`、构建日志）
 *    不能把主线程卡住；
 * 3. **失败静默**：上报是"锦上添花"，`fetch` 失败 / 接口 404（旧插件）一律吞掉，
 *    **不能影响终端本身**。
 *
 * ## 误报怎么办
 *
 * host 侧 `POST /__dsh_remote/ports/report` 必须 TCP 验证通过才入表，
 * 所以这里宽松一点没关系（`localhost:3000` 这种裸写也认）。
 *
 * ## 命令行来源（契约 §4 `command-line`）
 *
 * 输出扫描认不出 `java -Dserver.port=8080 -jar app.jar` 这种"静默服务"。
 * 用户在终端**敲下并回车**的那一行是最直接的线索：按 Enter 时解析一次，
 * 走同一条防抖/限速通道上报；**不能每敲一个字符就扫**，否则每输入一个数字
 * 都是一次候选。解析器与宿主侧共用 shared 的
 * `parseCommandLinePorts`，两边认的写法不会漂。
 */
import { parseCommandLinePorts } from '@zhangzhian/dsh-ide-shared/command-line'

/** 单帧扫描的字节上限（只取尾部：启动地址通常在输出的最后几行）。 */
export const FRAME_SCAN_LIMIT = 8 * 1024

/** 单帧最多报几个候选（防病态输出）。 */
export const MAX_CANDIDATES_PER_FRAME = 5

/** 扫描结果的防抖窗口：一帧帧输出攒 1s 再发一次请求。 */
export const REPORT_DEBOUNCE_MS = 1000

/** 每终端每秒最多上报几个候选（与 host 侧的限速对齐）。 */
export const REPORT_MAX_PER_SECOND = 5

/** 上报路由（host 侧契约 §7）。 */
const REPORT_PATH = '/__dsh_remote/ports/report'

/** 候选来源：输出扫描 / 用户敲下的命令行。 */
export type PortCandidateSource = 'terminal-output' | 'command-line'

/** 一条被识别出来的端口候选。 */
export interface PortCandidate {
  readonly port: number
  /** 证据（输出行 / 命令行原文，已截断），只用于排查/展示。 */
  readonly evidence: string
  readonly source: PortCandidateSource
}

/** 用户输入行缓冲上限（防粘贴一个巨大文本把内存撑住）。 */
export const COMMAND_LINE_MAX_CHARS = 4096

/** 上报目标（终端身份 + 可选 cwd）。 */
export interface PortScanTarget {
  readonly terminalId: string
  readonly cwd?: string
}

/** ANSI 转义序列（CSI / OSC）——扫描前必须剥掉，否则颜色码会把地址切开。 */
const ANSI_PATTERN = /\u001B\][^\u0007]*(?:\u0007|\u001B\\)|\u001B\[[0-9;?]*[ -/]*[@-~]/gu

/** 只有这些主机名/地址的裸端口才认（服务实际可转发的形态）。 */
const HOST_NAMES = 'localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]|::1'

/** 裸端口：`localhost:3000` / `127.0.0.1:8080` / `[::1]:3000` / `0.0.0.0:8081`。 */
const BARE_PORT_PATTERN = new RegExp(`(?:${HOST_NAMES}):(\\d{2,5})\\b`, 'giu')

/** 框架启动行（取端口号）。 */
const FRAMEWORK_PATTERNS: readonly RegExp[] = [
  // `Tomcat started on port(s): 8080 (http)` / `Netty started on port(s): 9000`
  // / 旧写法 `Tomcat started on port 8081`；`(http)` 协议后缀不能被吞进捕获组。
  /\b(?:Tomcat|Netty|Jetty|Undertow)\b[^\n]{0,80}?\bport(?:\(\s*s\s*\))?s?\s*[:=]?\s*(\d{2,5})\b/giu,
  // `listening on 0.0.0.0:3000` / `Listening on port 3000`
  /(?:listening|running)\b[^\n]{0,80}?(?:\bon|\bat|:)\s*(?:port\s*)?(\d{2,5})\b/giu,
  // `Server started on port 8080` / `server started: 8080`
  /server started[^\n]{0,80}?(?::|\bon|\bat)\s*(?:port\s*)?(\d{2,5})\b/giu,
]

/** 证据行最多留多少字符（host 侧字段上限 200）。 */
const EVIDENCE_LIMIT = 200

/**
 * 剥掉 ANSI 转义序列。
 *
 * @param text - 原始输出。
 * @returns 纯文本。
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

/**
 * 端口号是否合法（1..65535）。
 *
 * @param value - 文本数字。
 * @returns 端口，不合法时 undefined。
 */
function toPort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

/**
 * 从 URL 里取**显式写出**的端口。
 *
 * `new URL('http://host')` 的 `port` 是空串（默认端口），那种不该上报 ——
 * 否则每个 `https://example.com` 都会变成 443 候选。
 *
 * @param url - URL 原文。
 * @returns 端口；没有显式端口/解析失败时 undefined。
 */
function portOfUrl(url: string): number | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.port === '') return undefined
    return toPort(parsed.port)
  } catch {
    return undefined
  }
}

/**
 * 扫描一段终端输出，找出端口候选（纯函数）。
 *
 * @param text - 一段输出（可以是多行；超过 {@link FRAME_SCAN_LIMIT} 截尾部）。
 * @returns 去重后的候选（最多 {@link MAX_CANDIDATES_PER_FRAME} 条）。
 */
export function scanPorts(text: string): PortCandidate[] {
  if (typeof text !== 'string' || text === '') return []
  const limited = text.length > FRAME_SCAN_LIMIT ? text.slice(-FRAME_SCAN_LIMIT) : text
  const plain = stripAnsi(limited)
  const found = new Map<number, string>()

  /**
   * 记一个候选。
   * @param port - 端口。
   * @param evidence - 证据行。
   */
  const push = (port: number | undefined, evidence: string): void => {
    if (port === undefined || found.has(port)) return
    found.set(port, evidence.trim().slice(0, EVIDENCE_LIMIT))
  }

  for (const rawLine of plain.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue

    // ① http(s) URL：复用 links.ts 已经处理过折行/标点的那套正则。
    for (const match of findHttpUrls(line)) push(portOfUrl(match), line)

    // ② 裸主机:端口。
    BARE_PORT_PATTERN.lastIndex = 0
    let bare: RegExpExecArray | null
    while ((bare = BARE_PORT_PATTERN.exec(line)) !== null) push(toPort(bare[1]), line)

    // ③ 框架启动行。
    for (const pattern of FRAMEWORK_PATTERNS) {
      pattern.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = pattern.exec(line)) !== null) push(toPort(match[1]), line)
    }

    if (found.size >= MAX_CANDIDATES_PER_FRAME) break
  }

  return [...found.entries()]
    .slice(0, MAX_CANDIDATES_PER_FRAME)
    .map(([port, evidence]) => ({ port, evidence, source: 'terminal-output' as const }))
}

/**
 * 扫**用户敲下并回车**的一行命令，找显式端口（纯函数）。
 *
 * 与宿主侧 `parseCommandLinePorts` 共用同一份写法表；这里只负责把整行切成
 * argv 并补上证据。`mvn spring-boot:run`、`vite` 这种没写端口的命令返回空 ——
 * 不猜框架默认值。
 *
 * @param line - 用户输入行（不含提示符）。
 * @returns 去重后的候选（最多 {@link MAX_CANDIDATES_PER_FRAME} 条）。
 */
export function scanCommandLinePorts(line: string): PortCandidate[] {
  if (typeof line !== 'string') return []
  const trimmed = line.trim()
  if (trimmed === '') return []
  const evidence = trimmed.slice(0, EVIDENCE_LIMIT)
  return parseCommandLinePorts(trimmed.split(/\s+/u))
    .slice(0, MAX_CANDIDATES_PER_FRAME)
    .map((port) => ({ port, evidence, source: 'command-line' as const }))
}

/** 输入行跟踪器。 */
export interface CommandLineTracker {
  /**
   * 喂一段键盘输入（xterm 的 `onData` 原文）。
   *
   * @param data - 可能包含多个字符 / 控制字符。
   */
  push(data: string): void
  /** 丢弃半行（终端重建时用）。 */
  reset(): void
}

/**
 * 造一个输入行跟踪器：**只在 Enter（`\r`/`\n`）时提交**，退格 / Ctrl-C /
 * Ctrl-U 按终端习惯处理。
 *
 * 不在 `push` 里解析端口 —— 逐字符解析会为每个敲下的数字产生候选，而且
 * 上报要复用防抖/限速通道（见 {@link PortReporter.feedCommandLine}）。
 *
 * @param submit - 提交一行时调用（空行不调）。
 * @returns 跟踪器。
 */
export function createCommandLineTracker(submit: (line: string) => void): CommandLineTracker {
  let line = ''
  const emit = (): void => {
    const value = line
    line = ''
    if (value.trim() !== '') submit(value)
  }
  return {
    push(data) {
      // 方向键 / 历史搜索 / bracketed paste 的控制序列不该被当成命令文本。
      const plain = stripAnsi(data)
      for (const char of plain) {
        if (char === '\r' || char === '\n') {
          emit()
          continue
        }
        if (char === '\u0003' || char === '\u0015') {
          line = ''
          continue
        }
        if (char === '\u007f' || char === '\b') {
          line = line.slice(0, -1)
          continue
        }
        if (char < ' ') continue
        line += char
        if (line.length > COMMAND_LINE_MAX_CHARS) line = line.slice(line.length - COMMAND_LINE_MAX_CHARS)
      }
    },
    reset() {
      line = ''
    },
  }
}

/**
 * 从一行里找 http(s) URL。
 *
 * 复用 host 侧 `src/links.ts` 的正则（不 import 客户端态代码：`links.ts`
 * 本来就是两端共用、且可 node:test 的纯模块）。
 *
 * @param line - 一行纯文本。
 * @returns URL 原文列表。
 */
function findHttpUrls(line: string): string[] {
  const pattern = /https?:\/\/[^\s\u0000-\u001f\u007f<>"'`\\\u2000-\u206f\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/giu
  const urls: string[] = []
  pattern.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(line)) !== null) {
    const candidate = match[0].replace(/[.,;:!?，。；：！？、'"`）】》」』…]+$/u, '')
    if (portOfUrl(candidate) !== undefined) urls.push(candidate)
  }
  return urls
}

/** 上报器选项（测试可注入）。 */
export interface PortReporterOptions {
  /** 真正发请求的实现；默认 `fetch`（不可用时静默）。 */
  readonly post?: (candidate: PortCandidate, target: PortScanTarget) => void
  readonly now?: () => number
  readonly debounceMs?: number
  readonly maxPerSecond?: number
}

/** 上报器。 */
export interface PortReporter {
  /**
   * 喂一段刚刚写进 xterm 的输出。
   *
   * @param text - 输出文本。
   * @param target - 终端身份（terminalId / cwd）。
   */
  feed(text: string, target: PortScanTarget): void
  /**
   * 喂一行用户敲下并回车的命令（只解析显式端口）。
   *
   * 与 {@link feed} 共用同一个防抖窗口和每秒限额；同一端口同时来自输出与
   * 命令行时保留输出（`terminal-output` 证据更接近"服务真的在监听"）。
   *
   * @param line - 用户输入行。
   * @param target - 终端身份（terminalId / cwd）。
   */
  feedCommandLine(line: string, target: PortScanTarget): void
  /** 卸载（清掉防抖计时器）。 */
  dispose(): void
}

/**
 * 默认上报实现：`POST /__dsh_remote/ports/report`，失败静默。
 *
 * @param candidate - 候选。
 * @param target - 终端身份。
 */
function postReport(candidate: PortCandidate, target: PortScanTarget): void {
  if (typeof fetch !== 'function') return
  try {
    void fetch(REPORT_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-DSH-Remote': '1' },
      body: JSON.stringify({
        terminalId: target.terminalId,
        port: candidate.port,
        source: candidate.source,
        evidence: candidate.evidence,
        ...(target.cwd === undefined || target.cwd === '' ? {} : { cwd: target.cwd }),
      }),
    }).catch(() => undefined)
  } catch {
    // 同步抛（比如浏览器策略）也不能影响终端渲染。
  }
}

/**
 * 造一个上报器：**防抖 1s + 每终端每秒 ≤5 个候选 + 失败静默**。
 *
 * 同一终端在防抖窗口内重复扫到同一个端口只报一次；窗口结束后再扫到的
 * 同一个端口仍会再报一次（host 侧还有 5s 去重，两边的窗口不必一致）。
 *
 * @param options - 可注入的时间/上报实现。
 * @returns 上报器。
 */
export function createPortReporter(options: PortReporterOptions = {}): PortReporter {
  const now = options.now ?? Date.now
  const debounceMs = options.debounceMs ?? REPORT_DEBOUNCE_MS
  const maxPerSecond = options.maxPerSecond ?? REPORT_MAX_PER_SECOND
  const post = options.post ?? postReport
  /** 待发候选：端口 → 证据与来源。 */
  interface PendingPort {
    readonly evidence: string
    readonly source: PortCandidateSource
  }
  /** terminalId → 待发候选与最新 target。 */
  const pending = new Map<string, { target: PortScanTarget; ports: Map<number, PendingPort> }>()
  /** terminalId → 最近 1s 内已发时间戳。 */
  const sentAt = new Map<string, number[]>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const queue = (candidates: readonly PortCandidate[], target: PortScanTarget): void => {
    if (candidates.length === 0) return
    const entry = pending.get(target.terminalId) ?? { target, ports: new Map<number, PendingPort>() }
    entry.target = target
    for (const candidate of candidates) {
      const existing = entry.ports.get(candidate.port)
      // 输出扫描优先于命令行：同一个端口两边都认出来时保留更强的证据。
      if (existing !== undefined && (existing.source === 'terminal-output' || candidate.source === 'command-line')) {
        continue
      }
      entry.ports.set(candidate.port, { evidence: candidate.evidence, source: candidate.source })
    }
    pending.set(target.terminalId, entry)
    timer ??= setTimeout(flush, debounceMs)
    // Node 里（单测/SSR）定时器别把进程钉住；浏览器里没有 unref。
    ;(timer as { unref?: () => void }).unref?.()
  }

  const flush = (): void => {
    timer = undefined
    const time = now()
    for (const [terminalId, entry] of pending) {
      const recent = (sentAt.get(terminalId) ?? []).filter((at) => time - at < 1000)
      for (const [port, candidate] of entry.ports) {
        if (recent.length >= maxPerSecond) break
        recent.push(time)
        post({ port, evidence: candidate.evidence, source: candidate.source }, entry.target)
      }
      sentAt.set(terminalId, recent)
    }
    pending.clear()
  }

  return {
    feed(text, target) {
      queue(scanPorts(text), target)
    },
    feedCommandLine(line, target) {
      queue(scanCommandLinePorts(line), target)
    },
    dispose() {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      pending.clear()
      sentAt.clear()
    },
  }
}
