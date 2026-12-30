/** 归属判据的唯一一份：进程组命中优先，否则沿父链上溯最近的已知根；归属不到就丢弃（D4）。 */
export interface ProcessRow {
  readonly pid: number
  /** 父进程 pid；0 = 未知 / 无父。 */
  readonly ppid: number
  /** 进程组 id；全量 `ps -Ao pid=,ppid=` 拿不到，省略。 */
  readonly pgid?: number
}

/** 监听表的一行（已经过 `-nP` 归一，地址不带 IPv6 方括号）。 */
export interface ListenerRow {
  readonly pid: number
  /** `*` / `127.0.0.1` / `::1`。 */
  readonly address: string
  readonly port: number
}

/** 已知根：运行实例（进程组）/ 终端。 */
export interface KnownRoot {
  readonly owner: 'run' | 'terminal'
  readonly id: string
  /** 根自身 pid（运行实例组长 / 终端 pid）。 */
  readonly pid?: number
  /** 已知的进程组 id（运行实例组长 / 终端前台组）。 */
  readonly pgid?: number
}

/** 一条归属成功的端口；仍需注册表做 TCP 实测才会入表。 */
export interface CollectedPort {
  readonly port: number
  readonly address: string
  readonly pid: number
  readonly owner: 'run' | 'terminal'
  readonly rootId: string
}

export interface AttributionInput {
  readonly processes: readonly ProcessRow[]
  readonly listeners: readonly ListenerRow[]
  readonly roots: readonly KnownRoot[]
}

export interface ParsedLsof {
  readonly listeners: readonly ListenerRow[]
  /** 每一行都是认识的字段；false = 输出不认识，按采集失败处理。 */
  readonly recognized: boolean
}

export interface ParsedProcessTable {
  readonly processes: readonly ProcessRow[]
  readonly recognized: boolean
}

/** 父链上限：只防坏数据里的环，正常进程树远小于它。 */
const MAX_PARENT_HOPS = 64

const LSOF_TAGS = new Set(['p', 'c', 'f', 'n'])

/** 只认正整数（pid / 端口 / pgid 的边界收窄）。 */
function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** 从 lsof NAME 字段取地址与端口：`*:8080`、`127.0.0.1:5173`、`[::1]:3000`。 */
function parseListenName(name: string): { readonly address: string; readonly port: number } | undefined {
  const cleaned = name.replace(/\s*\(LISTEN\)\s*$/iu, '').trim()
  const index = cleaned.lastIndexOf(':')
  if (index <= 0) return undefined
  const port = Number(cleaned.slice(index + 1))
  const validPort = positiveInt(port)
  if (validPort === undefined || validPort > 65535) return undefined
  const rawAddress = cleaned.slice(0, index)
  const address = rawAddress.startsWith('[') && rawAddress.endsWith(']') ? rawAddress.slice(1, -1) : rawAddress
  return address === '' ? undefined : { address, port: validPort }
}

/** 解析 `lsof -F pcn` 输出；`p` 行按进程分段，`n` 行带监听地址。 */
export function parseLsofListeners(text: string): ParsedLsof {
  const listeners: ListenerRow[] = []
  let recognized = true
  let currentPid: number | undefined
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') continue
    const tag = line[0]
    if (tag === undefined || !LSOF_TAGS.has(tag)) {
      recognized = false
      continue
    }
    const value = line.slice(1)
    if (tag === 'p') {
      currentPid = positiveInt(Number(value))
      if (currentPid === undefined) recognized = false
      continue
    }
    if (tag !== 'n') continue
    const parsed = parseListenName(value)
    if (parsed === undefined) {
      recognized = false
      continue
    }
    if (currentPid !== undefined) listeners.push({ pid: currentPid, ...parsed })
  }
  return { listeners, recognized }
}

/** 解析 `ps -Ao pid=,ppid=` 输出；任何不认识的行都让本轮采集作废。 */
export function parseProcessTable(text: string): ParsedProcessTable {
  const processes: ProcessRow[] = []
  let recognized = text.trim() !== ''
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^(\d+)\s+(\d+)$/u.exec(line)
    if (match === null) {
      recognized = false
      continue
    }
    const pid = positiveInt(Number(match[1]))
    const ppid = Number(match[2])
    if (pid === undefined || !Number.isInteger(ppid) || ppid < 0) {
      recognized = false
      continue
    }
    processes.push({ pid, ppid })
  }
  return { processes, recognized }
}

/** 根的稳定排序键：输入顺序不影响归属结果。 */
function rootKey(root: KnownRoot): string {
  return `${root.owner}\u0000${root.id}`
}

/** 过滤非法根并按 owner/id 排序去重；同一根重复出现时保留第一个。 */
function normalizeRoots(roots: readonly KnownRoot[]): KnownRoot[] {
  const valid = roots.filter((root) => {
    if (root.id === '') return false
    return positiveInt(root.pid) !== undefined || positiveInt(root.pgid) !== undefined
  })
  const sorted = [...valid].sort((a, b) => (rootKey(a) < rootKey(b) ? -1 : rootKey(a) > rootKey(b) ? 1 : 0))
  const seen = new Set<string>()
  return sorted.filter((root) => {
    const key = rootKey(root)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

interface ProcessIndexEntry {
  readonly pid: number
  ppid: number
  pgid?: number
}

/** 合并同 pid 的多行（全量 ps 与按组 lsof 的结果会重叠）。 */
function indexProcesses(rows: readonly ProcessRow[]): Map<number, ProcessIndexEntry> {
  const index = new Map<number, ProcessIndexEntry>()
  for (const row of rows) {
    const pid = positiveInt(row.pid)
    if (pid === undefined) continue
    const previous = index.get(pid)
    const ppid = previous !== undefined && previous.ppid > 0 ? previous.ppid : row.ppid
    const pgid = positiveInt(row.pgid) ?? previous?.pgid
    index.set(pid, {
      pid,
      ppid,
      ...(pgid === undefined ? {} : { pgid }),
    })
  }
  return index
}

interface RootHit {
  readonly root: KnownRoot
  /** 0 = 监听进程自己就是根；1 = 进程组命中；2+ = 父链第几跳。 */
  readonly distance: number
}

/** 按 D4 找一个监听进程的归属根。 */
function nearestRoot(
  pid: number,
  processes: Map<number, ProcessIndexEntry>,
  byPid: Map<number, KnownRoot>,
  byPgid: Map<number, KnownRoot>,
): RootHit | undefined {
  const direct = byPid.get(pid)
  if (direct !== undefined) return { root: direct, distance: 0 }

  let hit: RootHit | undefined
  const ownPgid = processes.get(pid)?.pgid
  if (ownPgid !== undefined) {
    const byGroup = byPgid.get(ownPgid)
    if (byGroup !== undefined) hit = { root: byGroup, distance: 1 }
  }

  const visited = new Set<number>([pid])
  let cursor = pid
  for (let hop = 1; hop <= MAX_PARENT_HOPS; hop += 1) {
    const row = processes.get(cursor)
    if (row === undefined || row.ppid <= 0 || row.ppid === cursor) break
    cursor = row.ppid
    if (visited.has(cursor)) break
    visited.add(cursor)
    const root = byPid.get(cursor)
    if (root === undefined) continue
    const distance = 1 + hop
    if (hit === undefined || distance < hit.distance) hit = { root, distance }
    break
  }
  return hit
}

interface Candidate extends RootHit {
  readonly listener: ListenerRow
}

/** 同一端口多个候选时的确定性选择：先近，再根，再 pid，最后地址。 */
function preferred(a: Candidate, b: Candidate): boolean {
  if (a.distance !== b.distance) return a.distance < b.distance
  if (rootKey(a.root) !== rootKey(b.root)) return rootKey(a.root) < rootKey(b.root)
  if (a.listener.pid !== b.listener.pid) return a.listener.pid < b.listener.pid
  return a.listener.address < b.listener.address
}

/** 输入进程表 + 监听表 + 已知根，输出「端口 → 归属根」；每个端口一条。 */
export function attributeListeningPorts(input: AttributionInput): CollectedPort[] {
  const roots = normalizeRoots(input.roots)
  if (roots.length === 0) return []
  const processes = indexProcesses(input.processes)
  const byPid = new Map<number, KnownRoot>()
  const byPgid = new Map<number, KnownRoot>()
  for (const root of roots) {
    const pid = positiveInt(root.pid)
    const pgid = positiveInt(root.pgid)
    if (pid !== undefined && !byPid.has(pid)) byPid.set(pid, root)
    if (pgid !== undefined && !byPgid.has(pgid)) byPgid.set(pgid, root)
  }

  const best = new Map<number, Candidate>()
  for (const listener of input.listeners) {
    const pid = positiveInt(listener.pid)
    const port = positiveInt(listener.port)
    if (pid === undefined || port === undefined || port > 65535) continue
    const hit = nearestRoot(pid, processes, byPid, byPgid)
    if (hit === undefined) continue
    const candidate: Candidate = { ...hit, listener: { ...listener, pid, port } }
    const current = best.get(port)
    if (current === undefined || preferred(candidate, current)) best.set(port, candidate)
  }

  return [...best.values()]
    .sort((a, b) => a.listener.port - b.listener.port)
    .map((candidate) => ({
      port: candidate.listener.port,
      address: candidate.listener.address,
      pid: candidate.listener.pid,
      owner: candidate.root.owner,
      rootId: candidate.root.id,
    }))
}
