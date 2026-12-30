/**
 * **控制台槽位的日志缓冲**（票 06，ADR-0010）。
 *
 * ## 为什么缓冲不放在组件里
 *
 * 票 06 起「一个控制台 = 一个运行配置的槽位」，而这个槽位会被**五个地方**同时
 * 消费：运行 / 调试 / 构建 / 服务四个底部窗口 + 右栏「运行」页。如果缓冲是
 * `useLogTail` 的组件内 state，每处各订阅一条 `runs/console` 流、各存一份文本：
 *
 * - 「清除日志」只清得掉点的那一处，别的窗口还留着旧日志；
 * - 同一槽位在运行窗和运行页各有一份，滚动位置/内容会不一致；
 * - 同槽位再启动时「清空缓冲」要写五遍，漏一处就是串味。
 *
 * 所以缓冲收成**模块级单例**：键 = `<sessionId>\0<槽位键>`，与实例无关（槽位键
 * 由 `routing.ts` 的 `slotKeyOf()` 算：有配置 `config:<id>`，否则
 * `kind:module:entryPoint`）。谁渲染这个槽位，读到的就是同一份文本；清空也是
 * 同一个动作。
 *
 * ## 复用语义（同一槽位再启动）
 *
 * 槽位缓冲记住**当前实例**（`ownerRunId`，槽位里 `startedAt` 最大的那条）。
 * 每次收到 `runs/console` 帧时先对账：
 *
 * - owner 没变 → 保留缓冲（进程还在输出，文本继续追加）；
 * - owner 换了（同一配置又启动了一次）→ **清空该槽位**（文本 / lossy / spill /
 *   已打过的 `$ label` 头行 / 游标表），从新实例的第一段输出重新开始；
 * - owner 从无到有 → 只记下 owner（首次绑定时缓冲本来就是空的）。
 *
 * 这个过程只碰**这个槽位键**下的缓冲，所以不同槽位永远互不影响。
 *
 * ## 重放去重
 *
 * `runs/console` 流对每个订阅者从 cursor 0 重放所有历史（见宿主 `watch()`）。
 * 本缓冲按 `runId → 已消费 cursor` 去重：重新挂流 / 新槽位回填时，已经看过的
 * 增量不会二次追加。这也是「清除日志」之后即使重新挂流也不会把旧日志倒回来
 * 的原因（游标表和 owner 都保留）。
 *
 * ## 纯函数边界
 *
 * `reconcileSlotOwner()` / `appendRunLog()` / `appendLocalLine()` / `clearBuffer()` 都是
 * 纯函数（输入旧缓冲、输出新缓冲），单测直接打这些；`applyConsoleFrame()` 与
 * `appendConsoleLine()` 是写 store + 通知订阅者的两个副作用入口。
 */
import type { RunLogChunk, RunRecord, RunsFrame } from '../../contract.js'
import { slotKeyOf } from '../../routing.js'
import { appendChunk, commandLine } from '../../view.js'

/** 一份槽位缓冲（不可变快照；`useSyncExternalStore` 要求引用稳定）。 */
export interface ConsoleBuffer {
  /** 当前文本（已按 120k 字符截尾）。 */
  readonly text: string
  /** 展示用字符数（`LogTail` 的 bytes 输入；minimal 模式不画字节条）。 */
  readonly bytes: number
  /** 内存窗口丢过数据（宿主 `lossy` 语义）。 */
  readonly lossy: boolean
  /** 落盘的完整日志路径（lossy 时展示；清除日志**不删**这个文件）。 */
  readonly spillPath?: string | undefined
  /** 槽位里当前实例的 id（决定复用还是清空）。 */
  readonly ownerRunId?: string | undefined
  /** 清空/复用次数（调试与测试用；每次重置 +1）。 */
  readonly generation: number
  /** 已经打过 `$ label` + 命令行头行的 run id。 */
  readonly seen: ReadonlySet<string>
  /** runId → 已经消费到的字符游标（重放去重）。 */
  readonly cursors: ReadonlyMap<string, number>
}

/** 空缓冲（不可变，可安全共享 —— 服务端渲染也用它）。 */
export const EMPTY_CONSOLE_BUFFER: ConsoleBuffer = Object.freeze({
  text: '',
  bytes: 0,
  lossy: false,
  generation: 0,
  seen: new Set<string>(),
  cursors: new Map<string, number>(),
})

/**
 * 槽位里**当前实例**：`startedAt` 最大的那条。
 *
 * 同槽位的历史实例仍留在 `runs/live` 里（glossary：历史实例可保留，槽位只有一个），
 * 所以「谁是这个槽位当前的输出」必须按启动时间算，不能靠数组顺序。
 *
 * @param runs - run 列表（任意顺序）。
 * @param slotKey - 槽位键。
 * @returns 当前实例；还没有实例时 `undefined`。
 */
export function ownerRunOf(runs: readonly RunRecord[], slotKey: string): RunRecord | undefined {
  let owner: RunRecord | undefined
  for (const run of runs) {
    if (slotKeyOf(run) !== slotKey) continue
    if (owner === undefined || run.startedAt > owner.startedAt) owner = run
  }
  return owner
}

/**
 * 对一个槽位缓冲做「当前实例对账」。
 *
 * - 没有 owner / owner 相同：原样返回（引用稳定，不触发重渲染）；
 * - 第一次绑定 owner：只记 id（缓冲本来空，保留可能已到的输出）；
 * - owner 换了：**清空缓冲**（文本、lossy、spillPath、头行记录、游标表），
 *   `generation + 1` —— 这就是「同一槽位再启动 = 从头输出」的落点。
 *
 * @param buffer - 旧缓冲。
 * @param ownerRunId - 槽位当前实例 id（`undefined` = 这一帧里还没有）。
 * @returns 新缓冲（可能原样返回）。
 */
export function reconcileSlotOwner(
  buffer: ConsoleBuffer,
  ownerRunId: string | undefined,
): ConsoleBuffer {
  if (ownerRunId === undefined) return buffer
  if (buffer.ownerRunId === ownerRunId) return buffer
  if (buffer.ownerRunId === undefined) return { ...buffer, ownerRunId }
  return {
    ...EMPTY_CONSOLE_BUFFER,
    generation: buffer.generation + 1,
    ownerRunId,
  }
}

/** 一段日志的 `$ label` 头行（像终端里那样先说是哪条命令）。 */
function headerOf(run: RunRecord): string {
  return `\n$ ${run.label}\n> ${commandLine(run)}\n`
}

/**
 * 把一段日志增量并进槽位缓冲（纯函数）。
 *
 * - 同一 `cursor` 的增量只消费一次（重放去重）；
 * - `lossy` 时**替换**缓冲（宿主语义，见 `RunLogChunk`）；
 * - 某条 run 的第一段输出前补 `$ label` 头行（每个槽位各记各的 `seen`）。
 *
 * @param buffer - 旧缓冲。
 * @param chunk - 新到的增量。
 * @param run - 这段日志所属的 run（拿 label / 命令行打头行）。
 * @returns 新缓冲。
 */
export function appendRunLog(
  buffer: ConsoleBuffer,
  chunk: RunLogChunk,
  run: RunRecord | undefined,
): ConsoleBuffer {
  // 重放：这条 run 的这个游标已经消费过了。
  if (buffer.cursors.get(chunk.id) === chunk.cursor) return buffer
  // 空增量（只有游标前进）：只更新游标，避免无意义的状态替换。
  if (chunk.text === '' && chunk.cursor === (buffer.cursors.get(chunk.id) ?? 0)) return buffer

  const first = run !== undefined && !buffer.seen.has(run.id)
  const header = first && run !== undefined && !chunk.lossy ? headerOf(run) : ''
  const nextText = chunk.lossy
    ? appendChunk('', chunk)
    : appendChunk(buffer.text + header, chunk)
  const seen = first && run !== undefined ? new Set([...buffer.seen, run.id]) : buffer.seen
  const cursors = new Map(buffer.cursors)
  cursors.set(chunk.id, chunk.cursor)
  return {
    text: nextText,
    bytes: nextText.length,
    lossy: buffer.lossy || chunk.lossy,
    ...(chunk.spillPath === undefined ? (buffer.spillPath === undefined ? {} : { spillPath: buffer.spillPath }) : { spillPath: chunk.spillPath }),
    ...(buffer.ownerRunId === undefined ? {} : { ownerRunId: buffer.ownerRunId }),
    generation: buffer.generation,
    seen,
    cursors,
  }
}

/**
 * 「清除日志」：只清文本与 lossy/spill **展示态**，保留 owner / 头行记录 / 游标。
 *
 * 保留 owner 与游标是本票的关键取舍：
 * - owner 保留 → 下一帧对账不会把「清除」误判成「换实例」；
 * - 游标保留 → 重新挂流时重放的历史被去重丢弃，清过的日志不会倒回来；
 * - `spillPath` 只从展示态里去掉，**磁盘文件不动**（诊断资产）。
 *
 * @param buffer - 旧缓冲。
 * @returns 清空后的缓冲（引用一定变化）。
 */
export function clearBuffer(buffer: ConsoleBuffer): ConsoleBuffer {
  return {
    ...EMPTY_CONSOLE_BUFFER,
    ...(buffer.ownerRunId === undefined ? {} : { ownerRunId: buffer.ownerRunId }),
    generation: buffer.generation + 1,
    seen: buffer.seen,
    cursors: buffer.cursors,
  }
}

/**
 * 启动尝试写进控制台的本地行该挂在哪个 owner 下（spec §4.4：**合成 owner id**）。
 *
 * 真实实例不存在时缓冲的 owner 只能是合成值：
 * - 真实实例首帧到达 → `reconcileSlotOwner()` 判定 owner 变化 → 自动清空尝试行；
 * - 「同一配置重试」前显式 `clearConsoleSlot()`（启动链路的重试路径），避免旧失败行
 *   残留到下一次尝试。
 *
 * @param slotKey - 槽位键。
 * @returns 合成 owner id（`attempt:<slotKey>`）。
 */
export function attemptOwnerIdOf(slotKey: string): string {
  return `attempt:${slotKey}`
}

/**
 * 往槽位缓冲追加一行**本地生成**的文本（不是子进程输出）。
 *
 * 用途：把「保存后发生了什么」（热替换 / 拒绝 / warning）写进该实例的输出
 * （spec D8：输出是唯一出口，不新开面板、不加 toast）。这一行属于**当前实例**，
 * 所以在空缓冲上第一次写时顺手记下 owner —— 之后 `applyConsoleFrame` 的对账
 * 不会把它当成「换了实例」清掉。
 *
 * 注意：它不参与 `runs/console` 的游标去重（那不是流里的文本）；「清除日志」
 * 会连同这些行一起清掉，重放也不会把它们倒回来。
 *
 * @param buffer - 旧缓冲。
 * @param ownerRunId - 这一行属于哪条实例。
 * @param line - 要追加的一行（可含换行表示多行）。
 * @returns 新缓冲。
 */
export function appendLocalLine(
  buffer: ConsoleBuffer,
  ownerRunId: string,
  line: string,
): ConsoleBuffer {
  const separator = buffer.text === '' || buffer.text.endsWith('\n') ? '' : '\n'
  const text = `${buffer.text}${separator}${line}\n`
  return {
    ...buffer,
    text,
    bytes: text.length,
    ...(buffer.ownerRunId === undefined ? { ownerRunId } : {}),
  }
}

// ─────────────────────────── 模块级槽位缓冲仓库 ───────────────────────────

/** 键 = `<sessionId>\u0000<槽位键>`（两个部分都不含 NUL）。 */
function keyOf(sessionId: string, slotKey: string): string {
  return `${sessionId}\u0000${slotKey}`
}

/** 会话内最多保留多少个槽位缓冲（切换过很多槽位时淘汰最久没用的）。 */
const MAX_SLOTS_PER_SESSION = 24

/** 缓冲表（插入顺序 = 最近使用顺序）。 */
const buffers = new Map<string, ConsoleBuffer>()

/** 订阅者：key → 监听器集合。 */
const listeners = new Map<string, Set<() => void>>()

/**
 * 读一个槽位的缓冲（没有就建空的一份）。
 *
 * 引用必须稳定：`useSyncExternalStore` 每帧比较快照引用，每次 new 一个会让
 * 组件无限重渲染。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @returns 缓冲快照。
 */
export function consoleBufferOf(sessionId: string, slotKey: string): ConsoleBuffer {
  const key = keyOf(sessionId, slotKey)
  const hit = buffers.get(key)
  if (hit !== undefined) {
    touch(key, hit)
    return hit
  }
  buffers.set(key, EMPTY_CONSOLE_BUFFER)
  touch(key, EMPTY_CONSOLE_BUFFER)
  return EMPTY_CONSOLE_BUFFER
}

/**
 * 把 key 挪到最近使用位置，并淘汰同会话里最久没用的槽位。
 *
 * @param key - `<sessionId>\0<slotKey>`。
 * @param value - 当前值。
 */
function touch(key: string, value: ConsoleBuffer): void {
  buffers.delete(key)
  buffers.set(key, value)
  // 只统计**本会话**的槽位数（键前缀到 NUL 为止）。
  const sessionPrefix = key.slice(0, key.indexOf('\u0000') + 1)
  const sameSession: string[] = []
  for (const candidate of buffers.keys()) {
    if (candidate.startsWith(sessionPrefix)) sameSession.push(candidate)
  }
  while (sameSession.length > MAX_SLOTS_PER_SESSION) {
    const oldest = sameSession.shift()
    if (oldest === undefined || oldest === key) break
    buffers.delete(oldest)
    notifyKey(oldest)
  }
}

/**
 * 订阅一个槽位缓冲的变化。
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeConsoleBuffer(
  sessionId: string,
  slotKey: string,
  listener: () => void,
): () => void {
  const key = keyOf(sessionId, slotKey)
  const set = listeners.get(key) ?? new Set<() => void>()
  set.add(listener)
  listeners.set(key, set)
  return () => {
    const current = listeners.get(key)
    if (current === undefined) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(key)
  }
}

/** 通知一个槽位的订阅者。 */
function notifyKey(key: string): void {
  for (const listener of [...(listeners.get(key) ?? [])]) listener()
}

/**
 * 写一份缓冲（引用没变就不通知）。
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @param next - 新缓冲。
 */
function writeBuffer(sessionId: string, slotKey: string, next: ConsoleBuffer): void {
  const key = keyOf(sessionId, slotKey)
  const previous = buffers.get(key)
  if (previous === next) return
  buffers.set(key, next)
  touch(key, next)
  notifyKey(key)
}

/**
 * 把一帧 `runs/console` 应用到**被跟踪的槽位**上。
 *
 * 顺序有意为之：先对账 owner（新实例 → 清空该槽位），再追加这一帧的日志 ——
 * 否则新实例的第一段输出会先落进旧缓冲，再被清掉。
 *
 * @param sessionId - 会话 id。
 * @param frame - 宿主推来的一帧（全量 run 列表 + 日志增量）。
 * @param tracked - 正在被某个控制台正文消费的槽位键集合。
 */
export function applyConsoleFrame(
  sessionId: string,
  frame: RunsFrame,
  tracked: ReadonlySet<string>,
): void {
  /** 每个被跟踪槽位的当前实例（这一帧里 `startedAt` 最大的那条）。 */
  const owners = new Map<string, string>()
  for (const slotKey of tracked) {
    const owner = ownerRunOf(frame.runs, slotKey)
    if (owner === undefined) continue
    owners.set(slotKey, owner.id)
    const current = consoleBufferOf(sessionId, slotKey)
    const next = reconcileSlotOwner(current, owner.id)
    if (next !== current) writeBuffer(sessionId, slotKey, next)
  }
  const byId = new Map(frame.runs.map((run) => [run.id, run]))
  for (const chunk of frame.logs) {
    const run = byId.get(chunk.id)
    if (run === undefined) continue
    const slotKey = slotKeyOf(run)
    if (!tracked.has(slotKey)) continue
    /*
     * 只收**当前实例**的日志：同槽位的历史实例仍然留在 `runs/live` 里（glossary
     * 允许保留历史），但它们不属于这个控制台槽位。典型场景是「窗口关着时重跑了
     * 一次」——重新挂流会从 cursor 0 重放，不按 owner 过滤就会把上一条实例的
     * 日志和新实例的拼在一起。
     */
    const ownerId = owners.get(slotKey)
    if (ownerId !== undefined && chunk.id !== ownerId) continue
    const current = consoleBufferOf(sessionId, slotKey)
    const next = appendRunLog(current, chunk, run)
    if (next !== current) writeBuffer(sessionId, slotKey, next)
  }
}

/**
 * 把一行本地文本写进**某条实例所属槽位**的控制台缓冲（spec D8 的输出出口）。
 *
 * 与 `applyConsoleFrame` 共用同一个模块级缓冲：所有窗口 / 控制台正文读到的都是
 * 同一份文本，不需要为"热更新日志"另开一条展示通道。槽位键由 `slotKeyOf(run)`
 * 算（和窗口分组、日志分发同一条规则），所以同一配置重跑后它仍落在同一个槽位。
 *
 * @param sessionId - 会话 id。
 * @param run - 这一行属于哪条运行实例（决定槽位键与 owner）。
 * @param line - 要追加的文本（可含换行）。
 */
export function appendConsoleLine(sessionId: string, run: RunRecord, line: string): void {
  const slotKey = slotKeyOf(run)
  const current = consoleBufferOf(sessionId, slotKey)
  writeBuffer(sessionId, slotKey, appendLocalLine(current, run.id, line))
}

/**
 * 把一行本地文本写进**某个槽位**的控制台缓冲（启动尝试专用，spec §4.4）。
 *
 * 与 {@link appendConsoleLine} 的区别：那条按**实例**找槽位；启动尝试可能根本没有
 * 实例（编译失败在 spawn 之前），所以由调用方直接给槽位键。owner 用合成值
 * {@link attemptOwnerIdOf}：真实实例首帧到达时 owner 变化 → 自动清空尝试行。
 *
 * 注意：`appendLocalLine()` 只在缓冲还没有 owner 时记合成 owner —— 同槽位已有历史
 * 实例（owner 是旧 run id）时保持旧 owner，避免下一帧重放时被误判成「换实例」而把
 * 刚写进去的失败行清掉。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @param text - 要追加的文本（可多行）。
 */
export function appendLocalLineToSlot(sessionId: string, slotKey: string, text: string): void {
  const current = consoleBufferOf(sessionId, slotKey)
  writeBuffer(sessionId, slotKey, appendLocalLine(current, attemptOwnerIdOf(slotKey), text))
}

/**
 * 「清除日志」（用户右键菜单 / 未来的快捷键）。
 *
 * 只动本地缓冲：**不调用任何宿主端点**，所以进程照常跑、spill 文件照常留着。
 * 只清这一个槽位键（同会话其它槽位不受影响）。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 */
export function clearConsoleSlot(sessionId: string, slotKey: string): void {
  const current = consoleBufferOf(sessionId, slotKey)
  writeBuffer(sessionId, slotKey, clearBuffer(current))
}

// ─────────────────────────── 测试用 ───────────────────────────

/** 清空所有缓冲与订阅者（单测之间隔离用）。 */
export function resetConsoleBuffersForTest(): void {
  buffers.clear()
  listeners.clear()
}

/**
 * 读某个槽位的缓冲（**只读**；单测断言用）。
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @returns 缓冲；从没被跟踪过时 `undefined`。
 */
export function peekConsoleBuffer(sessionId: string, slotKey: string): ConsoleBuffer | undefined {
  return buffers.get(keyOf(sessionId, slotKey))
}
