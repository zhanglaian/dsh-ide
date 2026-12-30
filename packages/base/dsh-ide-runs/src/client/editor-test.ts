/**
 * 编辑器测试 gutter 的客户端状态与远端桥（`devtoolsTest` 服务）。
 *
 * 旧右侧「测试」面板已经移除；测试入口现在长在编辑器测试定义行旁。
 * 这个模块只负责：
 * - 按文件向宿主发现测试（`testDiscover({ uri })`，只拿当前文件）；
 * - 把发现树里的测试项压成“每行一个按钮”的标记，保留 providerId + itemIds
 *   交给宿主执行（客户端不拼命令、不猜 ID）；
 * - 记录每个标记的运行 / 通过 / 失败 / 取消状态与输出尾，供 gutter 显示；
 * - 并发运行多个测试（每个标记独立 requestId），点运行中的图标可取消。
 *
 * 发现读的是磁盘文件：编辑器在文件加载 / 保存后调用 `refresh()`，不要在每次
 * 按键时调用。结果表按标记 key 保存，重新发现后只要测试 id 不变，状态就还在。
 */
import type {
  TestDiscoveryView,
  TestItemView,
  TestRunOutcome,
  TestRunResult,
  TestStatus,
} from '../tests/contract.js'
import { runsClient } from './remote.js'

/** gutter 标记的可视状态。 */
export type EditorTestStatus = 'idle' | 'running' | 'passed' | 'failed' | 'skipped' | 'cancelled'

/** 一行测试标记（已带当前运行 / 最近结果状态）。 */
export interface EditorTestMark {
  /** 稳定标记 key（providerId + itemIds）；运行 / 取消 / 结果都以它为准。 */
  readonly id: string
  /** 1-based 行号（绘制用）。 */
  readonly line: number
  /** 测试名（tooltip / 提示条用）。 */
  readonly label: string
  readonly providerId: string
  /** 该行对应的测试项 id（参数化用例同一行时可能多个，一次运行整组）。 */
  readonly itemIds: readonly string[]
  /** 同一行合并的测试项数（≥1）。 */
  readonly itemCount: number
  readonly status: EditorTestStatus
  /** 失败 / 取消等可读信息（tooltip / 提示条）。 */
  readonly message?: string
  /** 最近一次运行的工具输出尾。 */
  readonly outputTail?: string
  readonly durationMs?: number
  /** 正在停止中（点击已经发出取消，等待运行结果收尾）。 */
  readonly cancelling?: boolean
}

/** `run()` 完成后的结果摘要（用于编辑器提示条）。 */
export interface EditorTestOutcome {
  readonly status: EditorTestStatus
  readonly message?: string
  readonly outputTail?: string
  readonly durationMs?: number
}

/** 文件编辑器消费的结构化测试服务（文件包只按这个形状类型接）。 */
export interface EditorTestApi {
  /** 当前已发现的测试标记（同步；不会触发请求）。 */
  marks(sessionId: string, path: string): readonly EditorTestMark[]
  /** 请求 / 刷新当前文件的测试发现（异步；结果通过 subscribe 通知）。 */
  refresh(sessionId: string, path: string, force?: boolean): void
  /** 运行某个标记对应的测试项；返回本次结果。 */
  run(sessionId: string, path: string, markId: string): Promise<EditorTestOutcome>
  /** 取消某个正在运行的标记对应的测试。 */
  cancel(sessionId: string, path: string, markId: string): void
  /** 当前会话的发现 / 运行状态变化订阅。 */
  subscribe(sessionId: string, listener: () => void): () => void
}

interface StoredResult {
  readonly status: EditorTestStatus
  readonly message?: string
  readonly outputTail?: string
  readonly durationMs?: number
}

interface RawMark {
  readonly id: string
  readonly line: number
  readonly label: string
  readonly providerId: string
  readonly itemIds: readonly string[]
  readonly itemCount: number
}

interface FileEntry {
  status: 'idle' | 'loading' | 'ready' | 'error'
  marks: readonly RawMark[]
  error?: string
  /** 发现代次：旧请求晚到不能覆盖新一次刷新。 */
  seq: number
  /** 发现进行中又收到刷新（例如加载与保存几乎同时）→ 完成后再来一次。 */
  refreshAgain: boolean
}

interface ActiveRun {
  readonly requestId: string
  readonly path: string
  readonly providerId: string
  readonly itemIds: readonly string[]
  readonly label: string
  cancelling: boolean
}

interface SessionState {
  readonly files: Map<string, FileEntry>
  readonly listeners: Set<() => void>
  readonly active: Map<string, ActiveRun>
  readonly results: Map<string, StoredResult>
}

interface EditorTestsRemote {
  readonly testDiscover?: (
    sessionId: string,
    request: { readonly uri?: string },
  ) => Promise<
    | { readonly ok: true; readonly value: TestDiscoveryView }
    | { readonly ok: false; readonly error: { readonly message: string } }
  >
  readonly testRun?: (
    sessionId: string,
    request: {
      readonly providerId: string
      readonly items: readonly string[]
      readonly requestId?: string
    },
  ) => Promise<
    | { readonly ok: true; readonly value: TestRunOutcome }
    | { readonly ok: false; readonly error: { readonly message: string } }
  >
  readonly testCancel?: (
    sessionId: string,
    requestId: string,
  ) => Promise<
    | { readonly ok: true; readonly value: { readonly cancelled: boolean } }
    | { readonly ok: false; readonly error: { readonly message: string } }
  >
}

const sessions = new Map<string, SessionState>()
let requestSeq = 0

function sessionOf(sessionId: string): SessionState {
  let session = sessions.get(sessionId)
  if (session === undefined) {
    session = { files: new Map(), listeners: new Set(), active: new Map(), results: new Map() }
    sessions.set(sessionId, session)
  }
  return session
}

function fileOf(session: SessionState, path: string): FileEntry {
  let entry = session.files.get(path)
  if (entry === undefined) {
    entry = { status: 'idle', marks: [], seq: 0, refreshAgain: false }
    session.files.set(path, entry)
  }
  return entry
}

function notify(session: SessionState): void {
  for (const listener of [...session.listeners]) {
    try {
      listener()
    } catch {
      // 一个订阅者抛错不能影响其它订阅者（编辑器重绘失败不该拖垮测试状态）。
    }
  }
}

function testsRemote(): EditorTestsRemote | undefined {
  const client = runsClient()
  if (client === undefined) return undefined
  return client.runs as unknown as EditorTestsRemote
}

function normalizeUriPath(value: string): string {
  let trimmed = value.trim().replaceAll('\\', '/')
  while (trimmed.startsWith('./')) trimmed = trimmed.slice(2)
  return trimmed
}

function matchesPath(rawUri: string | undefined, path: string): boolean {
  if (rawUri === undefined) return false
  return normalizeUriPath(rawUri) === normalizeUriPath(path)
}

function lineOfItem(item: TestItemView): number | undefined {
  const range = item.range
  if (range === undefined) return undefined
  const line = range.start.line
  if (!Number.isFinite(line) || line < 0) return undefined
  return Math.floor(line) + 1
}

/**
 * 从发现结果里抽出当前文件的“可点击测试行”。
 *
 * 只收叶子测试（或显式 `kind === 'test'` 的项）；文件 / 套件节点不画按钮。
 * 同一 provider 同一行的多个测试项（参数化 / 同行动态用例）合并成一个标记，
 * 点击时一次传全部 id，避免给每个参数各画一个重叠图标。同一行若被多个
 * provider 声明（例如 Vue 项目里 `typescript#test` 与 `vue#test` 都能跑 Vitest），
 * 以后注册的 provider 为准（平台按注册顺序返回 providers；更专门的语言插件
 * 通常后注册），避免两个图标叠在同一行。
 */
function marksFromDiscovery(view: TestDiscoveryView, path: string): readonly RawMark[] {
  interface Candidate {
    readonly providerId: string
    readonly line: number
    readonly label: string
    readonly id: string
  }
  const providers = Array.isArray(view.providers) ? view.providers : []
  const candidates: Candidate[] = []
  const seenIds = new Set<string>()
  const visit = (providerId: string, item: TestItemView): void => {
    const children = item.children ?? []
    const isTest =
      item.kind === 'test' ||
      (children.length === 0 && item.kind !== 'suite' && item.kind !== 'file')
    if (isTest && matchesPath(item.uri, path)) {
      const line = lineOfItem(item)
      if (line !== undefined && item.id !== '') {
        const key = `${providerId}\u0000${item.id}`
        if (!seenIds.has(key)) {
          seenIds.add(key)
          candidates.push({ providerId, line, label: item.label || item.id, id: item.id })
        }
      }
    }
    for (const child of children) visit(providerId, child)
  }
  for (const provider of providers) {
    for (const item of provider.items ?? []) visit(provider.providerId, item)
  }
  // 按平台返回的 provider 顺序逐个覆盖：同一行后注册的 provider 优先。
  const groups = new Map<number, { providerId: string; line: number; label: string; ids: string[] }>()
  for (const provider of providers) {
    const local = new Map<number, { providerId: string; line: number; label: string; ids: string[] }>()
    for (const candidate of candidates) {
      if (candidate.providerId !== provider.providerId) continue
      const existing = local.get(candidate.line)
      if (existing === undefined) {
        local.set(candidate.line, {
          providerId: candidate.providerId,
          line: candidate.line,
          label: candidate.label,
          ids: [candidate.id],
        })
      } else if (!existing.ids.includes(candidate.id)) {
        existing.ids.push(candidate.id)
      }
    }
    for (const [line, group] of local) groups.set(line, group)
  }
  return [...groups.values()]
    .sort((left, right) => left.line - right.line)
    .map((group) => {
      const itemIds = [...group.ids].sort()
      return {
        id: `${group.providerId}\u0000${itemIds.join('\u0000')}`,
        line: group.line,
        label: group.label,
        providerId: group.providerId,
        itemIds,
        itemCount: itemIds.length,
      }
    })
}

function statusOf(value: TestStatus): EditorTestStatus {
  switch (value) {
    case 'passed':
    case 'failed':
    case 'skipped':
    case 'cancelled':
      return value
    case 'queued':
    case 'running':
      return 'running'
  }
}

function failureMessageOf(result: TestRunResult): string | undefined {
  if (result.failure?.message !== undefined) return result.failure.message
  for (const entry of result.results ?? []) {
    if (entry.status === 'failed' && typeof entry.message === 'string' && entry.message !== '') {
      return entry.message
    }
  }
  return undefined
}

function resultOf(mark: RawMark, result: TestRunResult): StoredResult {
  const wanted = new Set(mark.itemIds)
  const entries = (result.results ?? []).filter((entry) => wanted.has(entry.id))
  let durationMs: number | undefined = result.durationMs
  if (durationMs === undefined) {
    let sum = 0
    let seen = false
    for (const entry of entries) {
      if (typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs)) {
        sum += entry.durationMs
        seen = true
      }
    }
    if (seen) durationMs = sum
  }
  const failed = entries.find((entry) => entry.status === 'failed')
  let status: EditorTestStatus
  if (result.status === 'cancelled') status = 'cancelled'
  else if (result.status === 'failed' || failed !== undefined) status = 'failed'
  else if (result.status === 'skipped') status = 'skipped'
  else if (result.status === 'passed') status = 'passed'
  else status = statusOf(result.status)
  let message = failureMessageOf(result)
  if (message === undefined && failed?.message !== undefined) message = failed.message
  if (message === undefined && status === 'cancelled') message = 'cancelled'
  const outputTail = result.outputTail ?? result.failure?.logTail
  return {
    status,
    ...(message === undefined ? {} : { message }),
    ...(outputTail === undefined ? {} : { outputTail }),
    ...(durationMs === undefined ? {} : { durationMs }),
  }
}

function decorated(session: SessionState, mark: RawMark): EditorTestMark {
  const active = session.active.get(mark.id)
  if (active !== undefined) {
    return {
      ...mark,
      status: 'running',
      ...(active.cancelling ? { cancelling: true, message: 'cancelling' } : {}),
    }
  }
  const stored = session.results.get(mark.id)
  return {
    ...mark,
    status: stored?.status ?? 'idle',
    ...(stored?.message === undefined ? {} : { message: stored.message }),
    ...(stored?.outputTail === undefined ? {} : { outputTail: stored.outputTail }),
    ...(stored?.durationMs === undefined ? {} : { durationMs: stored.durationMs }),
  }
}

/** 当前文件的测试标记（同步快照）。 */
function marks(sessionId: string, path: string): readonly EditorTestMark[] {
  const session = sessions.get(sessionId)
  if (session === undefined) return []
  const entry = session.files.get(path)
  if (entry === undefined) return []
  return entry.marks.map((mark) => decorated(session, mark))
}

/** 请求重新发现当前文件的测试。 */
function refresh(sessionId: string, path: string, force = false): void {
  const session = sessionOf(sessionId)
  const entry = fileOf(session, path)
  if (entry.status === 'loading') {
    // 同一帧里编辑器挂载 / 重新挂载可能触发多次；合并成一次发现。只有文件
    // 刚保存（force）才需要在本轮完成后再补一次，避免漏掉新内容。
    if (force) entry.refreshAgain = true
    return
  }
  const seq = ++entry.seq
  const api = testsRemote()
  if (api?.testDiscover === undefined) {
    entry.status = 'ready'
    entry.marks = []
    entry.error = undefined
    entry.refreshAgain = false
    notify(session)
    return
  }
  entry.status = 'loading'
  entry.refreshAgain = false
  const finish = (): void => {
    if (entry.seq !== seq) return
    notify(session)
    if (entry.refreshAgain) {
      entry.refreshAgain = false
      refresh(sessionId, path, true)
    }
  }
  void api
    .testDiscover(sessionId, { uri: path })
    .then((result) => {
      if (entry.seq !== seq) return
      if (!result.ok) {
        entry.status = 'error'
        entry.error = result.error.message
        entry.marks = []
        finish()
        return
      }
      entry.status = 'ready'
      entry.error = undefined
      entry.marks = marksFromDiscovery(result.value, path)
      finish()
    })
    .catch((cause: unknown) => {
      if (entry.seq !== seq) return
      entry.status = 'error'
      entry.error = cause instanceof Error ? cause.message : String(cause)
      entry.marks = []
      finish()
    })
}

function outcomeOfFailure(message: string): EditorTestOutcome {
  return { status: 'failed', message }
}

/** 运行一个测试标记。 */
async function run(sessionId: string, path: string, markId: string): Promise<EditorTestOutcome> {
  const session = sessionOf(sessionId)
  const entry = session.files.get(path)
  const raw = entry?.marks.find((mark) => mark.id === markId)
  if (raw === undefined) {
    return outcomeOfFailure('The test is no longer available. Save the file and try again.')
  }
  if (session.active.has(raw.id)) return outcomeOfFailure('This test is already running.')
  const api = testsRemote()
  if (api?.testRun === undefined) return outcomeOfFailure('The test service is not ready yet.')
  requestSeq += 1
  const requestId = `editor-test-${String(requestSeq)}-${Date.now().toString(36)}`
  const active: ActiveRun = {
    requestId,
    path,
    providerId: raw.providerId,
    itemIds: [...raw.itemIds],
    label: raw.label,
    cancelling: false,
  }
  session.active.set(raw.id, active)
  notify(session)
  let stored: StoredResult
  try {
    const outcome = await api.testRun(sessionId, {
      providerId: raw.providerId,
      items: [...raw.itemIds],
      requestId,
    })
    if (!outcome.ok) stored = { status: 'failed', message: outcome.error.message }
    else stored = resultOf(raw, outcome.value.result)
  } catch (cause: unknown) {
    stored = { status: 'failed', message: cause instanceof Error ? cause.message : String(cause) }
  }
  if (session.active.get(raw.id) === active) session.active.delete(raw.id)
  session.results.set(raw.id, stored)
  notify(session)
  return stored
}

/** 取消正在运行的测试标记。 */
function cancel(sessionId: string, _path: string, markId: string): void {
  const session = sessions.get(sessionId)
  if (session === undefined) return
  const active = session.active.get(markId)
  if (active === undefined || active.cancelling) return
  active.cancelling = true
  notify(session)
  const api = testsRemote()
  if (api?.testCancel === undefined) {
    active.cancelling = false
    notify(session)
    return
  }
  void api
    .testCancel(sessionId, active.requestId)
    .then((result) => {
      if (result.ok && result.value.cancelled) return
      active.cancelling = false
      notify(session)
    })
    .catch(() => {
      active.cancelling = false
      notify(session)
    })
}

/** 某会话的状态订阅。 */
function subscribe(sessionId: string, listener: () => void): () => void {
  const session = sessionOf(sessionId)
  session.listeners.add(listener)
  return () => {
    session.listeners.delete(listener)
  }
}

/** 供编辑器消费的完整测试面。 */
export const editorTestApi: EditorTestApi = { marks, refresh, run, cancel, subscribe }

/** 仅测试用：清空全部会话状态（不取消远端请求；测试里用假 remote）。 */
export function resetEditorTestsForTest(): void {
  sessions.clear()
}

/** 仅测试用：把一次发现结果直接写入缓存，便于纯状态 / 执行器测试。 */
export function seedEditorTestsForTest(
  sessionId: string,
  path: string,
  view: TestDiscoveryView,
): void {
  const session = sessionOf(sessionId)
  const entry = fileOf(session, path)
  entry.status = 'ready'
  entry.error = undefined
  entry.marks = marksFromDiscovery(view, path)
  notify(session)
}

/** 仅测试用：读取 / 覆盖一个标记的最近结果（不触发远端）。 */
export function setEditorTestResultForTest(
  sessionId: string,
  path: string,
  markId: string,
  result: StoredResult,
): void {
  const session = sessionOf(sessionId)
  const entry = fileOf(session, path)
  if (!entry.marks.some((mark) => mark.id === markId)) return
  session.results.set(markId, result)
  notify(session)
}

/** 测试用：取当前文件发现的错误 / 状态。 */
export function editorTestFileStateForTest(
  sessionId: string,
  path: string,
): { readonly status: string; readonly error?: string } {
  const entry = sessions.get(sessionId)?.files.get(path)
  if (entry === undefined) return { status: 'idle' }
  return { status: entry.status, ...(entry.error === undefined ? {} : { error: entry.error }) }
}
