/**
 * 测试运行 Agent 工具（Batch 2 D1）：`ide_tests_list` / `ide_test_run` /
 * `ide_test_result` / `ide_test_cancel`。
 *
 * ## 薄适配层
 *
 * 发现 / 运行 / 取消全部复用 `RunsService.testDiscover / testRun / testCancel`
 * （进而走 `TestRunCoordinator` + RoleGateway + 进程权限），这里不另写执行逻辑、
 * 不改现有 Remote 端点的行为与返回形状；工具只做：
 * - 会话作用域解析与工作区相对路径校验（root 只来自当前会话）；
 * - 生成唯一 `runId` 作为 `testRun` 的 `requestId`，**不等待**运行结束，立即返回句柄；
 * - 在插件 scope 内保存有界的运行记录（按 session 隔离，每会话至多
 *   {@link MAX_TEST_RECORDS_PER_SESSION} 条；卸载 / 清理时取消进行中的运行）；
 * - 查询时返回有界摘要（计数 + 前几条失败 + 裁剪后的 outputTail + `truncated`）。
 *
 * 未知 / 跨会话的 `runId` 一律返回可读 failure / `cancelled:false`，不泄漏其它会话的存在。
 */
import { randomUUID } from 'node:crypto'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import type {
  TestCancelResult,
  TestDiscoveryView,
  TestDiscoverInput,
  TestRunInput,
  TestRunOutcome,
} from '../tests/contract.js'
import {
  attachCleanup,
  clipText,
  joinCapped,
  messageOf,
  resolveTools,
  serviceReaderOf,
  validateWorkspaceRelativePath,
  type TruncationState,
} from './agent-util.js'

/** 每会话最多保留的运行记录数（含进行中；达到上限时先淘汰最早完成的记录）。 */
export const MAX_TEST_RECORDS_PER_SESSION = 50

/** `ide_test_result` 最多返回的失败项条数。 */
export const MAX_TEST_FAILURES = 5

/** 失败项 message / failure.message 的最大字符数。 */
export const MAX_TEST_MESSAGE_CHARS = 500

/** 单个失败项 outputTail 的最大字符数。 */
export const MAX_TEST_FAILURE_OUTPUT_CHARS = 400

/** 整体 outputTail 的最大字符数。 */
export const MAX_TEST_OUTPUT_TAIL_CHARS = 2000

/** `ide_tests_list` 最多返回的 provider 数。 */
export const MAX_DISCOVERY_PROVIDERS = 20

/** 每个 provider 最多返回的树节点数（含嵌套 children）。 */
export const MAX_DISCOVERY_NODES_PER_PROVIDER = 200

/** 测试树最大递归深度。 */
export const MAX_DISCOVERY_DEPTH = 8

/** `ide_tests_list` 最多返回的 issue 条数。 */
export const MAX_DISCOVERY_ISSUES = 20

/** id / uri 等标识类字段最大字符数。 */
export const MAX_TEST_ID_CHARS = 500

/** label / providerId 等展示字段最大字符数。 */
export const MAX_TEST_LABEL_CHARS = 200

/** 工具 render 的字符预算（避免超过宿主结果裁剪阈值）。 */
export const MAX_TEST_RENDER_CHARS = 6000

type TestRunStatus = 'running' | 'done' | 'failed' | 'cancelled'

interface FailureValue {
  code: string
  message: string
}

/** 工具消费的最小 RunsService 面（结构上由 `RunsService` 满足）。 */
export interface TestToolsService {
  testDiscover(scope: WorkspaceFileScope, request: TestDiscoverInput | string): Promise<TestDiscoveryView>
  testRun(scope: WorkspaceFileScope, request: TestRunInput): Promise<TestRunOutcome>
  testCancel(scope: WorkspaceFileScope, requestId: string): Promise<TestCancelResult>
}

export interface TestRunStartValue {
  ok: boolean
  runId?: string
  providerId?: string
  status?: TestRunStatus
  failure?: FailureValue
}

export interface TestResultCounts {
  passed: number
  failed: number
  skipped: number
  cancelled: number
  total: number
}

export interface TestResultValue {
  ok: boolean
  runId: string
  providerId?: string
  status?: TestRunStatus
  counts?: TestResultCounts
  failures?: JsonValue[]
  failuresTruncated?: boolean
  outputTail?: string
  outputTailTruncated?: boolean
  durationMs?: number
  truncated?: boolean
  failure?: FailureValue
}

export interface TestCancelValue {
  ok: boolean
  cancelled: boolean
  failure?: FailureValue
}

export interface DiscoveryToolValue {
  ok: boolean
  providers: JsonValue[]
  issues: JsonValue[]
  truncated: boolean
  failure?: FailureValue
}

export interface TestToolsHandle {
  dispose(): void
}

interface TestRunRecord {
  readonly runId: string
  readonly sessionId: string
  readonly providerId: string
  readonly items: readonly string[]
  readonly scope: WorkspaceFileScope
  status: TestRunStatus
  readonly startedAt: number
  settledAt?: number
  outcome?: TestRunOutcome
  failure?: FailureValue
}

interface FailureSummary {
  id: string
  status: string
  durationMs?: number
  message?: string
  failure?: { code?: string; message?: string }
  outputTail?: string
}

const failureSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string', required: true },
    message: { type: 'string', required: true },
  },
} as const

function sessionIdOf(scope: WorkspaceFileScope): string {
  return String(scope.sessionId)
}

/**
 * 一次测试运行句柄的存储（插件 scope 生命周期内有效）。
 *
 * 公开给测试与同包调试；工具层通过 `registerTestTools` 持有单例。
 */
export class TestRunStore {
  private readonly records = new Map<string, TestRunRecord>()

  /**
   * 启动一次异步测试运行：立即返回 `runId`（= `testRun.requestId`），不等待结果。
   * 启动前同步抛错 → 可读 failure（不登记记录）；异步失败 / reject → 记录为 failed。
   */
  start(
    service: TestToolsService,
    scope: WorkspaceFileScope,
    providerId: string,
    items: readonly string[],
  ): TestRunStartValue {
    const sessionId = sessionIdOf(scope)
    this.evictForSession(sessionId)
    if (this.countForSession(sessionId) >= MAX_TEST_RECORDS_PER_SESSION) {
      return {
        ok: false,
        failure: {
          code: 'too-many-runs',
          message:
            `This session already has ${String(MAX_TEST_RECORDS_PER_SESSION)} unfinished test runs. ` +
            'Wait for one with ide_test_result or cancel one with ide_test_cancel before starting another.',
        },
      }
    }
    const runId = `test-${randomUUID()}`
    const request: TestRunInput = { providerId, items: [...items], requestId: runId }
    let pending: Promise<TestRunOutcome>
    try {
      pending = Promise.resolve(service.testRun(scope, request))
    } catch (cause) {
      return {
        ok: false,
        failure: { code: 'start-failed', message: `Could not start the test run: ${messageOf(cause)}` },
      }
    }
    const record: TestRunRecord = {
      runId,
      sessionId,
      providerId,
      items: [...items],
      scope,
      status: 'running',
      startedAt: Date.now(),
    }
    this.records.set(runId, record)
    // 后台继续；两个分支都接住，避免卸载后成为 unhandled rejection。
    void pending.then(
      (outcome) => {
        this.finish(record, outcome)
      },
      (cause: unknown) => {
        this.fail(record, cause)
      },
    )
    return { ok: true, runId, providerId, status: 'running' }
  }

  /** 是否有本会话登记过的该 `runId` 记录（未知 / 跨会话 = false）。 */
  has(sessionId: string, runId: string): boolean {
    const record = this.records.get(runId)
    return record !== undefined && record.sessionId === sessionId
  }

  /** 查询状态 / 有界结果；未知与跨会话 handle 返回可读 failure。 */
  result(sessionId: string, rawRunId: string): TestResultValue {
    const runId = typeof rawRunId === 'string' ? rawRunId.trim() : ''
    if (runId === '') {
      return {
        ok: false,
        runId,
        failure: {
          code: 'invalid-run-id',
          message: 'runId must be a non-empty string returned by ide_test_run.',
        },
      }
    }
    const record = this.records.get(runId)
    if (record === undefined || record.sessionId !== sessionId) {
      return {
        ok: false,
        runId,
        failure: {
          code: 'unknown-run',
          message:
            `No test run "${runId}" exists in this session. ` +
            'Start runs with ide_test_run; handles are only visible in the session that started them.',
        },
      }
    }
    if (record.status === 'running') {
      return { ok: true, runId: record.runId, providerId: record.providerId, status: 'running' }
    }
    if (record.outcome === undefined) {
      return {
        ok: true,
        runId: record.runId,
        providerId: record.providerId,
        status: record.status,
        counts: { passed: 0, failed: 0, skipped: 0, cancelled: 0, total: 0 },
        failures: [],
        failuresTruncated: false,
        truncated: false,
        ...(record.failure === undefined ? {} : { failure: record.failure }),
      }
    }
    return summarizeOutcome(record)
  }

  /**
   * 取消所有进行中的记录并清空表（插件卸载 / scope 销毁时调用）。
   *
   * 取消走 `service.testCancel(record.scope, runId)`，与现有协调器同一套会话 +
   * requestId 隔离；取消失败不阻塞其它记录清理。运行中的后台 Promise 仍会 settle，
   * 但记录已清空（其 `.then` 分支已接管 rejection）。
   */
  dispose(service: TestToolsService | undefined): void {
    for (const record of [...this.records.values()]) {
      if (record.status !== 'running' || typeof service?.testCancel !== 'function') continue
      try {
        void Promise.resolve(service.testCancel(record.scope, record.runId)).catch(() => undefined)
      } catch {
        // 卸载清理：单个取消失败不影响其它记录。
      }
    }
    this.records.clear()
  }

  private finish(record: TestRunRecord, outcome: TestRunOutcome): void {
    if (record.settledAt !== undefined) return
    record.settledAt = Date.now()
    const result: unknown = outcome?.result
    if (!isRecordValue(result) || typeof result['status'] !== 'string') {
      record.status = 'failed'
      record.failure = { code: 'invalid-response', message: 'The test run returned no result.' }
      return
    }
    record.outcome = outcome
    const status = result['status']
    record.status =
      result['cancelled'] === true || status === 'cancelled'
        ? 'cancelled'
        : status === 'failed'
          ? 'failed'
          : 'done'
  }

  private fail(record: TestRunRecord, cause: unknown): void {
    if (record.settledAt !== undefined) return
    record.settledAt = Date.now()
    const aborted = cause instanceof Error && cause.name === 'AbortError'
    record.status = aborted ? 'cancelled' : 'failed'
    record.failure = {
      code: aborted ? 'cancelled' : 'run-failed',
      message: messageOf(cause),
    }
  }

  private countForSession(sessionId: string): number {
    let count = 0
    for (const record of this.records.values()) {
      if (record.sessionId === sessionId) count += 1
    }
    return count
  }

  /** 记录数达到上限时，先淘汰该会话最早完成的记录；全在运行中则留给调用方拒绝。 */
  private evictForSession(sessionId: string): void {
    let count = this.countForSession(sessionId)
    if (count < MAX_TEST_RECORDS_PER_SESSION) return
    for (const [runId, record] of this.records) {
      if (count < MAX_TEST_RECORDS_PER_SESSION) break
      if (record.sessionId !== sessionId || record.status === 'running') continue
      this.records.delete(runId)
      count -= 1
    }
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把 `TestRunOutcome` 投影成有界的模型可读摘要。 */
function summarizeOutcome(record: TestRunRecord): TestResultValue {
  const state: TruncationState = { truncated: false }
  const outcome = record.outcome
  const result: unknown = outcome?.result
  if (!isRecordValue(result)) {
    return {
      ok: true,
      runId: record.runId,
      providerId: record.providerId,
      status: record.status,
      counts: { passed: 0, failed: 0, skipped: 0, cancelled: 0, total: 0 },
      failures: [],
      failuresTruncated: false,
      truncated: false,
      failure: { code: 'invalid-response', message: 'The test run returned no result.' },
    }
  }
  const rawResults: readonly unknown[] = Array.isArray(result['results']) ? result['results'] : []
  const counts: TestResultCounts = { passed: 0, failed: 0, skipped: 0, cancelled: 0, total: 0 }
  for (const entry of rawResults) {
    counts.total += 1
    if (!isRecordValue(entry)) continue
    switch (entry['status']) {
      case 'passed':
        counts.passed += 1
        break
      case 'failed':
        counts.failed += 1
        break
      case 'skipped':
        counts.skipped += 1
        break
      case 'cancelled':
        counts.cancelled += 1
        break
      default:
        break
    }
  }
  const failures: FailureSummary[] = []
  for (const entry of rawResults) {
    if (failures.length >= MAX_TEST_FAILURES) break
    if (!isRecordValue(entry) || entry['status'] !== 'failed') continue
    const summary: FailureSummary = {
      id: clipText(entry['id'], MAX_TEST_ID_CHARS, state) ?? 'unknown',
      status: 'failed',
    }
    const durationMs = entry['durationMs']
    if (typeof durationMs === 'number' && Number.isFinite(durationMs)) summary.durationMs = durationMs
    const message = clipText(entry['message'], MAX_TEST_MESSAGE_CHARS, state)
    if (message !== undefined) summary.message = message
    const failure = isRecordValue(entry['failure']) ? entry['failure'] : undefined
    if (failure !== undefined) {
      const detail: { code?: string; message?: string } = {}
      const failureCode = clipText(failure['code'], 100, state)
      if (failureCode !== undefined) detail.code = failureCode
      const failureMessage = clipText(failure['message'], MAX_TEST_MESSAGE_CHARS, state)
      if (failureMessage !== undefined) detail.message = failureMessage
      if (detail.code !== undefined || detail.message !== undefined) summary.failure = detail
    }
    const outputTail = clipText(entry['outputTail'], MAX_TEST_FAILURE_OUTPUT_CHARS, state)
    if (outputTail !== undefined) summary.outputTail = outputTail
    failures.push(summary)
  }
  const rawOutputTail =
    typeof result['outputTail'] === 'string'
      ? result['outputTail']
      : isRecordValue(result['failure']) && typeof result['failure']['logTail'] === 'string'
        ? result['failure']['logTail']
        : undefined
  const outputTailTruncated =
    rawOutputTail !== undefined && rawOutputTail.length > MAX_TEST_OUTPUT_TAIL_CHARS
  const outputTail =
    rawOutputTail === undefined
      ? undefined
      : clipText(rawOutputTail, MAX_TEST_OUTPUT_TAIL_CHARS, state)
  let failure: FailureValue | undefined
  if (isRecordValue(result['failure'])) {
    failure = {
      code: clipText(result['failure']['code'], 100, state) ?? 'provider-failed',
      message:
        clipText(result['failure']['message'], MAX_TEST_MESSAGE_CHARS, state) ??
        'The test run failed.',
    }
  }
  const failuresTruncated = counts.failed > failures.length
  const truncated = state.truncated || failuresTruncated
  const durationMs =
    typeof result['durationMs'] === 'number' && Number.isFinite(result['durationMs'])
      ? result['durationMs']
      : undefined
  return {
    ok: true,
    runId: record.runId,
    providerId: record.providerId,
    status: record.status,
    counts,
    failures: failures as unknown as JsonValue[],
    failuresTruncated,
    ...(outputTail === undefined ? {} : { outputTail, outputTailTruncated }),
    ...(durationMs === undefined ? {} : { durationMs }),
    truncated,
    ...(failure === undefined ? {} : { failure }),
  }
}

/** 测试发现结果 → 有界投影（超出上限 / 字符串裁剪时 `truncated: true`）。 */
export function boundDiscovery(view: unknown): DiscoveryToolValue {
  const state: TruncationState = { truncated: false }
  const raw = isRecordValue(view) ? view : {}
  const providersRaw: readonly unknown[] = Array.isArray(raw['providers']) ? raw['providers'] : []
  const providers: JsonValue[] = []
  for (const entry of providersRaw) {
    if (providers.length >= MAX_DISCOVERY_PROVIDERS) {
      state.truncated = true
      break
    }
    if (!isRecordValue(entry)) continue
    const providerId = clipText(entry['providerId'], MAX_TEST_LABEL_CHARS, state)
    if (providerId === undefined || providerId.trim() === '') continue
    const items = clipItemTree(entry['items'], providerId, state, { nodes: 0 }, 0, new Set())
    const provider: Record<string, JsonValue> = { providerId, items }
    const label = clipText(entry['label'], MAX_TEST_LABEL_CHARS, state)
    if (label !== undefined) provider['label'] = label
    providers.push(provider)
  }
  const issuesRaw: readonly unknown[] = Array.isArray(raw['issues']) ? raw['issues'] : []
  const issues: JsonValue[] = []
  for (const entry of issuesRaw) {
    if (issues.length >= MAX_DISCOVERY_ISSUES) {
      state.truncated = true
      break
    }
    if (!isRecordValue(entry)) continue
    const message = clipText(entry['message'], MAX_TEST_MESSAGE_CHARS, state)
    const code = clipText(entry['code'], 100, state)
    if (message === undefined || code === undefined) continue
    const issue: Record<string, JsonValue> = { code, message }
    const providerId = clipText(entry['providerId'], MAX_TEST_LABEL_CHARS, state)
    if (providerId !== undefined) issue['providerId'] = providerId
    issues.push(issue)
  }
  return { ok: true, providers, issues, truncated: state.truncated }
}

function clipItemTree(
  raw: unknown,
  providerId: string,
  state: TruncationState,
  budget: { nodes: number },
  depth: number,
  seen: Set<object>,
): JsonValue[] {
  if (!Array.isArray(raw)) return []
  const out: JsonValue[] = []
  for (const entry of raw) {
    if (budget.nodes >= MAX_DISCOVERY_NODES_PER_PROVIDER) {
      state.truncated = true
      break
    }
    if (!isRecordValue(entry)) continue
    if (seen.has(entry)) {
      state.truncated = true
      continue
    }
    if (depth > MAX_DISCOVERY_DEPTH) {
      state.truncated = true
      continue
    }
    seen.add(entry)
    const id = clipText(entry['id'], MAX_TEST_ID_CHARS, state)
    if (id === undefined || id.trim() === '') continue
    budget.nodes += 1
    const label = clipText(entry['label'], MAX_TEST_LABEL_CHARS, state) ?? id
    const node: Record<string, JsonValue> = { providerId, id, label }
    const kind = clipText(entry['kind'], 50, state)
    if (kind !== undefined) node['kind'] = kind
    const uri = clipText(entry['uri'], MAX_TEST_ID_CHARS, state)
    if (uri !== undefined) node['uri'] = uri
    if (isRecordValue(entry['range'])) node['range'] = entry['range'] as unknown as JsonValue
    if (entry['debug'] === true) node['debug'] = true
    const rawChildren = entry['children']
    if (Array.isArray(rawChildren) && rawChildren.length > 0) {
      if (depth >= MAX_DISCOVERY_DEPTH) {
        state.truncated = true
      } else {
        const children = clipItemTree(rawChildren, providerId, state, budget, depth + 1, seen)
        if (children.length > 0) node['children'] = children
      }
    }
    out.push(node)
  }
  return out
}

// ───────────────────────────── render ─────────────────────────────

interface RenderItem {
  providerId: string
  id: string
  label: string
  kind?: string
  uri?: string
  debug?: boolean
  children?: RenderItem[]
}

interface RenderProvider {
  providerId: string
  label?: string
  items: RenderItem[]
}

interface RenderIssue {
  providerId?: string
  code: string
  message: string
}

function appendItemLines(lines: string[], items: readonly RenderItem[], depth: number): void {
  for (const item of items) {
    const kind = item.kind ?? 'item'
    const label = item.label === '' ? item.id : item.label
    const idSuffix = item.id === label ? '' : ` [id: ${item.id}]`
    const uriSuffix = item.uri !== undefined && item.uri !== label ? ` (${item.uri})` : ''
    lines.push(`${'  '.repeat(depth)}- ${kind}: ${label}${idSuffix}${uriSuffix}`)
    if (item.children !== undefined && item.children.length > 0) {
      appendItemLines(lines, item.children, depth + 1)
    }
  }
}

function renderDiscovery(value: DiscoveryToolValue): string {
  if (!value.ok) return `Could not discover tests: ${value.failure?.message ?? 'unknown error'}`
  const providers = value.providers as unknown as RenderProvider[]
  const issues = value.issues as unknown as RenderIssue[]
  if (providers.length === 0 && issues.length === 0) {
    return (
      'No test providers were discovered for this workspace. ' +
      'Install or enable a language plugin that provides tests, or pass a different path/languageId.'
    )
  }
  const lines: string[] = []
  lines.push(`Discovered ${String(providers.length)} test provider(s).`)
  for (const provider of providers) {
    const label =
      provider.label !== undefined && provider.label !== provider.providerId
        ? ` (${provider.label})`
        : ''
    lines.push(`Provider ${provider.providerId}${label}: ${String(provider.items.length)} top-level item(s)`)
    if (provider.items.length === 0) lines.push('  (no tests discovered)')
    else appendItemLines(lines, provider.items, 1)
  }
  if (issues.length > 0) {
    lines.push(`Issues (${String(issues.length)}):`)
    for (const issue of issues) {
      const prefix = issue.providerId !== undefined ? `${issue.providerId} ` : ''
      lines.push(`- ${prefix}${issue.code}: ${issue.message}`)
    }
  }
  if (value.truncated) {
    lines.push('Output was truncated; narrow with path/languageId to see more.')
  } else {
    lines.push('Next: call ide_test_run with a providerId and optional item ids; empty items runs the whole provider.')
  }
  return joinCapped(
    lines,
    MAX_TEST_RENDER_CHARS,
    '… (summary shortened; narrow the request to see more)',
  )
}

function renderRunStart(value: TestRunStartValue): string {
  if (!value.ok) return `Could not start tests: ${value.failure?.message ?? 'unknown reason'}`
  return (
    `Started test run ${value.runId ?? '?'} (provider ${value.providerId ?? '?'}, status running). ` +
    `Next: call ide_test_result with runId "${value.runId ?? ''}" to check progress and read bounded failures/output, ` +
    `or ide_test_cancel to stop it.`
  )
}

function renderResult(value: TestResultValue): string {
  if (!value.ok) {
    return `Could not read test run ${value.runId}: ${value.failure?.message ?? 'unknown error'}`
  }
  if (value.status === 'running') {
    return (
      `Test run ${value.runId} (provider ${value.providerId ?? '?'}) is still running. ` +
      'Call ide_test_result again with the same runId, or ide_test_cancel to stop it.'
    )
  }
  const lines: string[] = []
  lines.push(`Test run ${value.runId} (provider ${value.providerId ?? '?'}): ${value.status ?? 'done'}.`)
  if (value.counts !== undefined) {
    const counts = value.counts
    const duration =
      value.durationMs === undefined ? '' : ` Duration: ${String(Math.round(value.durationMs))} ms.`
    lines.push(
      `Counts: passed ${String(counts.passed)}, failed ${String(counts.failed)}, ` +
        `skipped ${String(counts.skipped)}, cancelled ${String(counts.cancelled)}, total ${String(counts.total)}.${duration}`,
    )
  }
  if (value.failure !== undefined) {
    lines.push(`Run failure (${value.failure.code}): ${value.failure.message}`)
  }
  if (value.truncated === true) {
    lines.push('(Output was truncated; counts cover all test results, only summarized details are shown.)')
  }
  const failures = Array.isArray(value.failures)
    ? (value.failures as unknown as FailureSummary[])
    : []
  if (failures.length > 0) {
    const header =
      value.failuresTruncated === true
        ? `Failures (first ${String(failures.length)}; more omitted):`
        : `Failures (${String(failures.length)}):`
    lines.push(header)
    for (const failure of failures) {
      const detail = failure.failure?.message ?? failure.message
      lines.push(`- ${failure.id}${detail === undefined ? '' : `: ${detail}`}`)
      if (failure.outputTail !== undefined && failure.outputTail !== '') {
        lines.push(`  output tail: ${failure.outputTail.replaceAll('\n', '\n  ')}`)
      }
    }
  }
  if (value.outputTail !== undefined && value.outputTail !== '') {
    lines.push('Output tail:')
    lines.push(value.outputTail)
  }
  return joinCapped(
    lines,
    MAX_TEST_RENDER_CHARS,
    '… (summary shortened; reduce the failure count by rerunning narrower items)',
  )
}

function renderCancel(args: { runId: string }, value: TestCancelValue): string {
  if (!value.ok) {
    return `Could not cancel test run ${args.runId}: ${value.failure?.message ?? 'unknown error'}`
  }
  if (value.cancelled) {
    return (
      `Cancelled test run ${args.runId}. ` +
      'Call ide_test_result with the same runId to confirm the final status.'
    )
  }
  return (
    `No active test run ${args.runId} was cancelled — it may have already finished, or the id is unknown in this session. ` +
    'Use ide_test_result for runs started in this session.'
  )
}

// ───────────────────────────── 注册 ─────────────────────────────

/**
 * 注册 4 个测试 Agent 工具。
 *
 * @param ctx - 注入 scope（`ctx.inject(['runs', 'tools'], scope => ...)`）。
 * @param service - `RunsService`（或结构相同的替身）。
 * @returns `{ dispose }`：卸载清理（取消进行中的运行、清空记录、注销工具）；幂等。
 */
export function registerTestTools(ctx: Context, service: TestToolsService): TestToolsHandle {
  const tools = resolveTools(ctx)
  if (tools === undefined) return { dispose: () => {} }
  const store = new TestRunStore()
  const disposers: Array<() => void> = []
  let disposed = false

  const register = (tool: ToolDefinition): void => {
    const dispose = tools.register(tool)
    if (typeof dispose === 'function') disposers.push(dispose as () => void)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try {
      store.dispose(service)
    } catch {
      // 清理运行记录不应阻塞工具注销。
    }
    for (const disposeTool of disposers.splice(0)) {
      try {
        disposeTool()
      } catch {
        // 卸载清理：单个 disposer 失败不影响其它工具。
      }
    }
  }

  register(
    defineTool({
      name: 'ide_tests_list',
      description:
        'Discover tests in this workspace through the same Language Platform test providers as the Tests panel. ' +
        'Optionally narrow by a workspace-relative path and/or languageId. Returns providers with their test tree ' +
        '(ids can be passed to ide_test_run; empty items runs the whole provider) and discovery issues. Output is bounded; ' +
        'truncated marks omitted or clipped entries. Read-only; call this before ide_test_run.',
      parameters: {
        path: {
          type: 'string',
          description: 'Workspace-relative file or directory to narrow discovery (no absolute paths or "..").',
        },
        languageId: {
          type: 'string',
          description: 'Optional language id to restrict discovery to one language.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            providers: { type: 'array', required: true, items: { type: 'json' } },
            issues: { type: 'array', required: true, items: { type: 'json' } },
            truncated: { type: 'boolean', required: true },
            failure: failureSchema,
          },
        },
        render: (_args, value) => textBlock(renderDiscovery(value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        let scope: WorkspaceFileScope
        try {
          scope = await agentScope(exec, serviceReaderOf(ctx))
        } catch (cause) {
          return {
            ok: false,
            providers: [],
            issues: [],
            truncated: false,
            failure: { code: 'session-unavailable', message: messageOf(cause) },
          }
        }
        let uri: string | undefined
        if (args.path !== undefined) {
          const checked = validateWorkspaceRelativePath(workspaceRootOf(scope), args.path)
          if (!checked.ok) {
            return {
              ok: false,
              providers: [],
              issues: [],
              truncated: false,
              failure: { code: 'invalid-path', message: checked.message },
            }
          }
          uri = checked.path
        }
        const languageId =
          typeof args.languageId === 'string' && args.languageId.trim() !== ''
            ? args.languageId.trim()
            : undefined
        const request: TestDiscoverInput = {
          ...(uri === undefined ? {} : { uri }),
          ...(languageId === undefined ? {} : { languageId }),
        }
        try {
          const view = await service.testDiscover(scope, request)
          return boundDiscovery(view)
        } catch (cause) {
          return {
            ok: false,
            providers: [],
            issues: [],
            truncated: false,
            failure: { code: 'discover-failed', message: messageOf(cause) },
          }
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_test_run',
      description:
        'Start tests asynchronously and return a runId handle immediately (it does not wait for the run to finish). ' +
        'Call ide_tests_list first to get providerId and test item ids; pass items (test/suite/file ids), or omit/empty ' +
        'to run the whole provider. Use ide_test_result with the returned runId to poll status and read bounded failures/output, ' +
        'and ide_test_cancel to cancel an in-flight run. Runs are isolated to the calling session and a bounded number of ' +
        'recent run records is kept per session. This executes the provider through the same permission-gated execution path ' +
        'as the IDE, not a separate runner.',
      parameters: {
        providerId: {
          type: 'string',
          required: true,
          description: 'Canonical test provider id returned by ide_tests_list (e.g. python#test).',
        },
        items: {
          type: 'array',
          description:
            'Optional test/suite/file item ids from ide_tests_list. Omit or pass an empty array to run the whole provider.',
          items: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            runId: { type: 'string' },
            providerId: { type: 'string' },
            status: { type: 'string', enum: ['running', 'done', 'failed', 'cancelled'] },
            failure: failureSchema,
          },
        },
        render: (_args, value) => textBlock(renderRunStart(value)),
      },
      async execute(args, exec) {
        const providerId = typeof args.providerId === 'string' ? args.providerId.trim() : ''
        if (providerId === '') {
          return {
            ok: false,
            failure: {
              code: 'invalid-request',
              message: 'providerId must be a non-empty test provider id; call ide_tests_list first.',
            },
          }
        }
        let scope: WorkspaceFileScope
        try {
          scope = await agentScope(exec, serviceReaderOf(ctx))
        } catch (cause) {
          return {
            ok: false,
            failure: { code: 'session-unavailable', message: messageOf(cause) },
          }
        }
        const items = Array.isArray(args.items) ? [...args.items] : []
        return store.start(service, scope, providerId, items)
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_test_result',
      description:
        'Read the status and bounded result of a test run started by ide_test_run in this session. While running it returns ' +
        'status "running"; once finished it returns status "done" | "failed" | "cancelled" with counts, the first few failed ' +
        'test summaries, a clipped outputTail, and truncated when content was clipped or omitted. Unknown or cross-session ' +
        'runIds return a readable failure. Read-only; safe to poll with backoff.',
      parameters: {
        runId: {
          type: 'string',
          required: true,
          description: 'The runId returned by ide_test_run in this session.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            runId: { type: 'string', required: true },
            providerId: { type: 'string' },
            status: { type: 'string', enum: ['running', 'done', 'failed', 'cancelled'] },
            counts: {
              type: 'object',
              additionalProperties: false,
              properties: {
                passed: { type: 'integer', required: true },
                failed: { type: 'integer', required: true },
                skipped: { type: 'integer', required: true },
                cancelled: { type: 'integer', required: true },
                total: { type: 'integer', required: true },
              },
            },
            failures: { type: 'array', items: { type: 'json' } },
            failuresTruncated: { type: 'boolean' },
            outputTail: { type: 'string' },
            outputTailTruncated: { type: 'boolean' },
            durationMs: { type: 'number' },
            truncated: { type: 'boolean' },
            failure: failureSchema,
          },
        },
        render: (_args, value) => textBlock(renderResult(value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        let scope: WorkspaceFileScope
        try {
          scope = await agentScope(exec, serviceReaderOf(ctx))
        } catch (cause) {
          return {
            ok: false,
            runId: args.runId,
            failure: { code: 'session-unavailable', message: messageOf(cause) },
          }
        }
        return store.result(sessionIdOf(scope), args.runId)
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_test_cancel',
      description:
        'Cancel an in-flight test run started by ide_test_run in this session. Returns { ok: true, cancelled }; ' +
        'cancelled false means the run already finished or the id is unknown in this session. Follow with ide_test_result ' +
        'to confirm the final status. Uses the same session-scoped cancellation as the Tests panel.',
      parameters: {
        runId: {
          type: 'string',
          required: true,
          description: 'The runId returned by ide_test_run in this session.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            cancelled: { type: 'boolean', required: true },
            failure: failureSchema,
          },
        },
        render: (args, value) => textBlock(renderCancel(args, value)),
      },
      async execute(args, exec) {
        let scope: WorkspaceFileScope
        try {
          scope = await agentScope(exec, serviceReaderOf(ctx))
        } catch (cause) {
          return {
            ok: false,
            cancelled: false,
            failure: { code: 'session-unavailable', message: messageOf(cause) },
          }
        }
        const runId = typeof args.runId === 'string' ? args.runId.trim() : ''
        if (runId === '') {
          return {
            ok: false,
            cancelled: false,
            failure: {
              code: 'invalid-request',
              message: 'runId must be a non-empty string returned by ide_test_run.',
            },
          }
        }
        if (!store.has(sessionIdOf(scope), runId)) {
          // 未知 / 跨会话：不调用服务，直接如实返回未取消。
          return { ok: true, cancelled: false }
        }
        try {
          const result = await service.testCancel(scope, runId)
          return { ok: true, cancelled: result?.cancelled === true }
        } catch (cause) {
          return {
            ok: false,
            cancelled: false,
            failure: { code: 'cancel-failed', message: messageOf(cause) },
          }
        }
      },
    }),
  )

  attachCleanup(ctx, dispose, 'dsh-ide-runs: test agent tools')
  return { dispose }
}
