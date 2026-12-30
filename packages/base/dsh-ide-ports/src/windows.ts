/**
 * Windows 端口采集适配：`netstat` 拿监听端口 + PID，CIM（wmic 兜底）拿父子关系。
 *
 * Windows 没有 lsof、也没有 POSIX 进程组，所以进程范围只能靠 ppid 树从已知根
 * （运行实例 pid / 终端 pid / DSH 宿主 pid）往下走。归属判据仍是
 * {@link attributeListeningPorts}——这里只负责把系统工具的输出喂成
 * `ProcessRow` / `ListenerRow`（D3/D11）。
 *
 * 所有解析器都返回 `recognized`：输出不认识时调用方按采集失败处理（`ok: false`），
 * 保留上一份快照，而不是把「工具换了输出格式」误当成「端口都没了」。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  attributeListeningPorts,
  type KnownRoot,
  type ListenerRow,
  type ParsedProcessTable,
  type ProcessRow,
} from './attribution.js'
import {
  runCommand,
  type CollectionSpawnHandle,
  type CollectionSubprocess,
  type PortCollectionResult,
  type PortCollector,
  type PortCollectorOptions,
  type RunCollectionOptions,
} from './collector.js'

/** netstat 一行的解析结果。 */
export interface ParsedNetstat {
  readonly listeners: readonly ListenerRow[]
  /** 输出是否是可识别的 netstat 输出；false = 本轮采集作废。 */
  readonly recognized: boolean
}

/** 去掉行尾 CR、BOM 与空行（三个 Windows 工具的输出都是 CRLF）。 */
function splitLines(text: string): string[] {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text
  const lines: string[] = []
  for (const rawLine of body.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() !== '') lines.push(line)
  }
  return lines
}

/**
 * 从 netstat 的本地地址字段取地址与端口。
 *
 * 形态：`0.0.0.0:135`、`127.0.0.1:5939`、`[::]:8080`、`[::1]:3000`。
 * 通配绑定归一成 `*`，与 POSIX `lsof` 的 `*:8080` 同一个口径。
 * @param value - Local Address 列。
 * @returns 地址与端口；解析不出来时 undefined。
 */
function parseNetstatAddress(value: string): { readonly address: string; readonly port: number } | undefined {
  const index = value.lastIndexOf(':')
  if (index <= 0) return undefined
  const port = Number(value.slice(index + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined
  let address = value.slice(0, index)
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1)
  return {
    address: address === '' || address === '*' || address === '0.0.0.0' || address === '::' ? '*' : address,
    port,
  }
}

/** 英文版 netstat 的列头；本地化表头认不出，所以它只用来确认「这是 netstat 输出」。 */
const NETSTAT_HEADER = /^Proto\b/iu

/**
 * 解析 `netstat -ano -p tcp`。
 *
 * 列：`Proto Local Address Foreign Address State PID`。只采信 `LISTENING` 行；
 * 表头行的语言不参与判定（只看行首是不是 TCP，表头只用于识别输出本身）。
 * @param text - netstat 的 stdout。
 * @returns 监听行与识别结果。
 */
export function parseNetstatListeners(text: string): ParsedNetstat {
  const listeners: ListenerRow[] = []
  let recognized = false
  for (const rawLine of text.split('\n')) {
    const line = (rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine).trim()
    if (line === '') continue
    if (NETSTAT_HEADER.test(line)) {
      recognized = true
      continue
    }
    const fields = line.split(/\s+/u)
    const proto = fields[0]?.toUpperCase()
    if (proto !== 'TCP' && proto !== 'TCPV6') continue
    if (fields.length < 5) {
      recognized = false
      continue
    }
    const state = fields[3] ?? ''
    if (state.toUpperCase() !== 'LISTENING') {
      recognized = true
      continue
    }
    const local = fields[1] ?? ''
    const pid = Number(fields[4])
    const parsed = parseNetstatAddress(local)
    if (parsed === undefined || !Number.isInteger(pid) || pid <= 0) {
      recognized = false
      continue
    }
    recognized = true
    listeners.push({ pid, ...parsed })
  }
  return { listeners, recognized }
}

/** 去掉 CSV 单元格两侧的引号（PowerShell 只给字符串加引号，这里统一处理）。 */
function stripCsvQuotes(cell: string): string {
  const trimmed = cell.trim()
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed
}

/** 两列（pid, ppid）都取非负整数；CIM 的 System Idle Process 是 0/0。 */
function processRowOf(pid: number, ppid: number): ProcessRow | undefined {
  if (!Number.isInteger(pid) || pid < 0 || !Number.isInteger(ppid) || ppid < 0) return undefined
  return { pid, ppid }
}

/**
 * 解析 `Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId
 * | ConvertTo-Csv -NoTypeInformation`。
 *
 * 用 CSV 而不是默认表格：表格的列头/列宽受区域设置与控制台宽度影响，CSV 的属性名
 * 是固定的。没有表头或一行数据都没有（CIM 不可用）都按「输出不认识」处理。
 * @param text - PowerShell 的 stdout。
 * @returns 进程行与识别结果。
 */
export function parseCimProcessTable(text: string): ParsedProcessTable {
  const rows = splitLines(text).map((line) => line.split(',').map(stripCsvQuotes))
  const headerIndex = rows.findIndex(
    (cells) => cells.includes('ProcessId') && cells.includes('ParentProcessId'),
  )
  if (headerIndex < 0) return { processes: [], recognized: false }
  const header = rows[headerIndex] ?? []
  const pidIndex = header.indexOf('ProcessId')
  const ppidIndex = header.indexOf('ParentProcessId')
  if (pidIndex < 0 || ppidIndex < 0) return { processes: [], recognized: false }

  const processes: ProcessRow[] = []
  let recognized = true
  for (const cells of rows.slice(headerIndex + 1)) {
    const row = processRowOf(Number(cells[pidIndex]), Number(cells[ppidIndex]))
    if (row === undefined) {
      recognized = false
      continue
    }
    processes.push(row)
  }
  return { processes, recognized: recognized && processes.length > 0 }
}

/**
 * 解析 `wmic process get ProcessId,ParentProcessId` 的表格输出。
 *
 * 表头按属性名字母序（`ParentProcessId  ProcessId`），所以按名字找列，不假设顺序。
 * @param text - wmic 的 stdout。
 * @returns 进程行与识别结果。
 */
export function parseWmicProcessTable(text: string): ParsedProcessTable {
  const lines = splitLines(text)
  const headerIndex = lines.findIndex((line) => {
    const fields = line.trim().split(/\s+/u)
    return fields.includes('ProcessId') && fields.includes('ParentProcessId')
  })
  if (headerIndex < 0) return { processes: [], recognized: false }
  const header = (lines[headerIndex] ?? '').trim().split(/\s+/u)
  const pidIndex = header.indexOf('ProcessId')
  const ppidIndex = header.indexOf('ParentProcessId')
  if (pidIndex < 0 || ppidIndex < 0) return { processes: [], recognized: false }

  const processes: ProcessRow[] = []
  let recognized = true
  for (const line of lines.slice(headerIndex + 1)) {
    const fields = line.trim().split(/\s+/u)
    const row = processRowOf(Number(fields[pidIndex]), Number(fields[ppidIndex]))
    if (row === undefined) {
      recognized = false
      continue
    }
    processes.push(row)
  }
  return { processes, recognized: recognized && processes.length > 0 }
}

/** Windows 单条命令超时：PowerShell 冷启动 + CIM 100–300ms，留足余量（D14）。 */
export const WINDOWS_COLLECT_TIMEOUT_MS = 3000

/** Windows 轮询间隔（D11：CIM 单次 100–300ms，2 秒一次）。 */
export const WINDOWS_COLLECT_INTERVAL_MS = 2000

const NETSTAT_ARGV = ['netstat', '-ano', '-p', 'tcp'] as const
const CIM_ARGV = [
  'powershell',
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Csv -NoTypeInformation',
] as const
const WMIC_ARGV = ['wmic', 'process', 'get', 'ProcessId,ParentProcessId'] as const

const failed: PortCollectionResult = { ok: false, ports: [] }

/** 根上有没有可用的 pid（Windows 没有进程组，pgid 在这里没有意义）。 */
function hasRootPid(roots: readonly KnownRoot[]): boolean {
  return roots.some((root) => root.id !== '' && typeof root.pid === 'number' && Number.isInteger(root.pid) && root.pid > 0)
}

interface ProcessTableAttempt {
  readonly argv: readonly string[]
  readonly parse: (text: string) => ParsedProcessTable
  readonly label: string
}

const PROCESS_TABLE_ATTEMPTS: readonly ProcessTableAttempt[] = [
  { argv: CIM_ARGV, parse: parseCimProcessTable, label: 'Get-CimInstance' },
  { argv: WMIC_ARGV, parse: parseWmicProcessTable, label: 'wmic' },
]

/**
 * 拿进程表：CIM 优先，不可用或输出不认识时换 wmic。
 * @param runtime - 子进程运行时。
 * @param timeoutMs - 单条命令超时。
 * @param options - 日志与 spawn 回调。
 * @returns 进程行；两种工具都不可用时 undefined。
 */
async function readProcessTable(
  runtime: CollectionSubprocess,
  timeoutMs: number,
  options: RunCollectionOptions,
): Promise<ParsedProcessTable | undefined> {
  for (const attempt of PROCESS_TABLE_ATTEMPTS) {
    const text = await runCommand(runtime, attempt.argv, timeoutMs, options.onSpawn)
    if (text === undefined) {
      options.log?.debug(`ports: collector failed: ${attempt.label}`)
      continue
    }
    const parsed = attempt.parse(text)
    if (!parsed.recognized) {
      options.log?.debug(`ports: collector failed: unrecognized ${attempt.label} output`)
      continue
    }
    return parsed
  }
  return undefined
}

/**
 * 采集一轮 Windows 端口：`netstat` 监听表 ∩ CIM/wmic 进程树的已知根。
 *
 * 与 POSIX 采集器同一个 `{ ok, ports }` 契约：`ok: false` 时调用方保留上一份快照。
 * 空根 / 只有 pgid 的根不扫描（Windows 上判断不了进程范围，宁可不动）。
 * @param runtime - 子进程运行时（拿不到时返回失败）。
 * @param roots - 已知根（运行实例 pid / 终端 pid / DSH 宿主 pid）。
 * @param options - 超时、日志与 spawn 回调。
 * @returns 归属成功的端口。
 */
export async function collectWindowsListeningPorts(
  runtime: CollectionSubprocess | undefined,
  roots: readonly KnownRoot[],
  options: RunCollectionOptions = {},
): Promise<PortCollectionResult> {
  if (!hasRootPid(roots)) return { ok: true, ports: [] }
  if (runtime === undefined) return failed

  const timeoutMs = options.timeoutMs ?? WINDOWS_COLLECT_TIMEOUT_MS
  const netstatText = await runCommand(runtime, NETSTAT_ARGV, timeoutMs, options.onSpawn)
  if (netstatText === undefined) {
    options.log?.debug('ports: collector failed: netstat')
    return failed
  }
  const listeners = parseNetstatListeners(netstatText)
  if (!listeners.recognized) {
    options.log?.debug('ports: collector failed: unrecognized netstat output')
    return failed
  }

  const processes = await readProcessTable(runtime, timeoutMs, options)
  if (processes === undefined) {
    options.log?.debug('ports: collector failed: no process tree (Get-CimInstance + wmic)')
    return failed
  }

  return {
    ok: true,
    ports: attributeListeningPorts({ processes: processes.processes, listeners: listeners.listeners, roots }),
  }
}

/**
 * 宿主装配：动态等 `subprocess`；拿不到时 collect 返回 `ok: false`。
 *
 * 与 POSIX 工厂同构（在途命令跟踪 + stop），但只在 win32 被平台工厂选中。
 * @param ctx - 宿主上下文。
 * @param options - 超时与日志。
 * @returns 采集器。
 */
export function createWindowsPortCollector(ctx: Context, options: PortCollectorOptions = {}): PortCollector {
  let runtime: CollectionSubprocess | undefined
  let stopped = false
  const inflight = new Set<CollectionSpawnHandle>()

  ctx.inject(['subprocess'], (scope) => {
    runtime = scope.subprocess as unknown as CollectionSubprocess
    return () => {
      runtime = undefined
    }
  })

  return {
    pollIntervalMs: WINDOWS_COLLECT_INTERVAL_MS,
    collect: (roots) =>
      stopped
        ? Promise.resolve(failed)
        : collectWindowsListeningPorts(runtime, roots, {
            ...options,
            onSpawn: (handle) => {
              inflight.add(handle)
              const forget = (): void => {
                inflight.delete(handle)
              }
              handle.done.then(forget, forget)
            },
          }),
    stop: () => {
      stopped = true
      for (const handle of inflight) {
        try {
          handle.terminate()
        } catch {
          // 停不下来也只能这样：采集失败不影响调用方。
        }
      }
      inflight.clear()
    },
  }
}
