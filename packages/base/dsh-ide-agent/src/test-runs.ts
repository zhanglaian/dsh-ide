/**
 * `/ide test run|result|cancel` 的人类命令专用运行记录（有界、按会话隔离）。
 *
 * 与 `dsh-ide-runs` 的模型工具运行记录同构但不共享代码：本包是纯宿主包，
 * 不 import 运行包；这里只负责：
 * - 立即返回 `runId`（= `testRun` 的 `requestId`），不等待运行结束；
 * - 在插件实例 / 命令调用方内保存有界记录（每会话默认至多 50 条；达到上限时
 *   先淘汰该会话最早完成的记录，全在运行中则拒绝新运行）；
 * - 查询时返回有界摘要（计数、前 5 条失败、裁剪后的 outputTail），
 *   未知 / 跨会话的句柄一律给出可读错误，不泄露其它会话的存在；
 * - 取消只对同一会话登记过且仍在运行的 `runId` 调用 `runs.testCancel`，
 *   最终状态以 `result` 观察到的 `testRun` 结果为准（不伪造已取消）。
 *
 * 底层发现 / 运行 / 取消完全复用宿主 `runs` 服务（`testDiscover` /
 * `testRun` / `testCancel`），不新增执行器或模型工具。
 */
import { randomUUID } from 'node:crypto'
import type {
  IdeFailure,
  IdeTestCancelValue,
  IdeTestCounts,
  IdeTestFailureSummary,
  IdeTestRunInput,
  IdeTestRunOutcome,
  IdeTestRunStartValue,
  IdeTestRunStatus,
  IdeTestRunValue,
  IdeTestService,
  IdeWorkspaceScope,
} from './types.js'

/** 每会话最多保留的测试运行记录数（含进行中；达到上限时先淘汰最早完成的记录）。 */
export const IDE_MAX_TEST_RECORDS_PER_SESSION = 50

/** `/ide test result` 最多展示的失败项条数。 */
export const IDE_MAX_TEST_FAILURES_SHOWN = 5

/** 失败项 message / failure.message 的最大字符数。 */
export const IDE_MAX_TEST_MESSAGE_CHARS = 500

/** 单个失败项 outputTail 的最大字符数。 */
export const IDE_MAX_TEST_FAILURE_OUTPUT_CHARS = 400

/** 整体 outputTail 的最大字符数。 */
export const IDE_MAX_TEST_OUTPUT_TAIL_CHARS = 2000

/** 测试 id 的最大字符数。 */
export const IDE_MAX_TEST_ID_CHARS = 500

/** 失败码的最大字符数。 */
export const IDE_MAX_TEST_FAILURE_CODE_CHARS = 100

/** 运行记录存储选项（测试可注入时钟与更小的容量）。 */
export interface IdeTestRunStoreOptions {
  readonly maxRecordsPerSession?: number | undefined
  readonly now?: (() => number) | undefined
}

interface SummaryData {
  readonly providerId: string
  readonly status: IdeTestRunStatus
  readonly counts: IdeTestCounts
  readonly failures: readonly IdeTestFailureSummary[]
  readonly failuresTruncated: boolean
  readonly outputTail?: string | undefined
  readonly outputTailTruncated?: boolean | undefined
  readonly durationMs?: number | undefined
  readonly truncated: boolean
  readonly failure?: IdeFailure | undefined
}

interface RunRecord {
  readonly runId: string
  readonly sessionId: string
  readonly providerId: string
  readonly scope: IdeWorkspaceScope
  status: IdeTestRunStatus
  settledAt?: number
  summary?: SummaryData
}

interface TruncationState {
  truncated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clipValue(value: unknown, max: number, state: TruncationState): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.length <= max) return value
  state.truncated = true
  return `${value.slice(0, max)}…`
}

function clipTailValue(value: string, max: number): string {
  if (value.length <= max) return value
  return `…${value.slice(value.length - Math.max(0, max - 1))}`
}

function clipPlain(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) {
    const message = cause.message.trim()
    return message === '' ? cause.name : message
  }
  if (typeof cause === 'string' && cause.trim() !== '') return cause.trim()
  return 'Unknown error'
}

function sessionIdOf(scope: IdeWorkspaceScope): string {
  return String(scope.sessionId)
}

function emptyCounts(): IdeTestCounts {
  return { passed: 0, failed: 0, skipped: 0, cancelled: 0, total: 0 }
}

function emptySummary(
  providerId: string,
  status: IdeTestRunStatus,
  failure?: IdeFailure | undefined,
): SummaryData {
  return {
    providerId,
    status,
    counts: emptyCounts(),
    failures: [],
    failuresTruncated: false,
    truncated: false,
    ...(failure === undefined ? {} : { failure }),
  }
}

/**
 * 把一次 `testRun` 的 `result` 投影成有界摘要（丢弃全量结果，避免长期持有大对象）。
 * @param providerId - provider id。
 * @param status - 已归一化的运行状态。
 * @param result - `testRun` 返回的原始 `result` 记录。
 * @returns 有界摘要。
 */
function summarizeResult(
  providerId: string,
  status: IdeTestRunStatus,
  result: Record<string, unknown>,
): SummaryData {
  const state: TruncationState = { truncated: false }
  const rawResults: readonly unknown[] = Array.isArray(result['results']) ? result['results'] : []
  const counts = { passed: 0, failed: 0, skipped: 0, cancelled: 0, total: 0 }
  for (const entry of rawResults) {
    counts.total += 1
    if (!isRecord(entry)) continue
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

  const failures: IdeTestFailureSummary[] = []
  for (const entry of rawResults) {
    if (failures.length >= IDE_MAX_TEST_FAILURES_SHOWN) break
    if (!isRecord(entry) || entry['status'] !== 'failed') continue
    const summary: {
      id: string
      status: string
      durationMs?: number
      message?: string
      failure?: { code?: string; message?: string }
      outputTail?: string
    } = {
      id: clipValue(entry['id'], IDE_MAX_TEST_ID_CHARS, state) ?? 'unknown',
      status: 'failed',
    }
    const durationMs = finiteNumber(entry['durationMs'])
    if (durationMs !== undefined) summary.durationMs = durationMs
    const message = clipValue(entry['message'], IDE_MAX_TEST_MESSAGE_CHARS, state)
    if (message !== undefined) summary.message = message
    if (isRecord(entry['failure'])) {
      const failure = entry['failure']
      const detail: { code?: string; message?: string } = {}
      const failureCode = clipValue(failure['code'], IDE_MAX_TEST_FAILURE_CODE_CHARS, state)
      if (failureCode !== undefined) detail.code = failureCode
      const failureMessage = clipValue(failure['message'], IDE_MAX_TEST_MESSAGE_CHARS, state)
      if (failureMessage !== undefined) detail.message = failureMessage
      if (detail.code !== undefined || detail.message !== undefined) summary.failure = detail
    }
    const rawFailureOutput = entry['outputTail']
    if (typeof rawFailureOutput === 'string' && rawFailureOutput.length > IDE_MAX_TEST_FAILURE_OUTPUT_CHARS) {
      state.truncated = true
    }
    const outputTail =
      typeof rawFailureOutput === 'string'
        ? clipTailValue(rawFailureOutput, IDE_MAX_TEST_FAILURE_OUTPUT_CHARS)
        : undefined
    if (outputTail !== undefined) summary.outputTail = outputTail
    failures.push(summary)
  }

  const failureRecord = isRecord(result['failure']) ? result['failure'] : undefined
  const rawOutputTail =
    typeof result['outputTail'] === 'string'
      ? result['outputTail']
      : failureRecord !== undefined && typeof failureRecord['logTail'] === 'string'
        ? failureRecord['logTail']
        : undefined
  const outputTailTruncated =
    rawOutputTail !== undefined && rawOutputTail.length > IDE_MAX_TEST_OUTPUT_TAIL_CHARS
  const outputTail =
    rawOutputTail === undefined
      ? undefined
      : clipTailValue(rawOutputTail, IDE_MAX_TEST_OUTPUT_TAIL_CHARS)
  if (outputTailTruncated) state.truncated = true

  let failure: IdeFailure | undefined
  if (failureRecord !== undefined) {
    const codeText = clipValue(failureRecord['code'], IDE_MAX_TEST_FAILURE_CODE_CHARS, state)
    const messageText = clipValue(failureRecord['message'], IDE_MAX_TEST_MESSAGE_CHARS, state)
    failure = {
      code: codeText !== undefined && codeText !== '' ? codeText : 'provider-failed',
      message:
        messageText !== undefined && messageText !== '' ? messageText : 'The test run failed.',
    }
  }
  const failuresTruncated = counts.failed > failures.length
  const durationMs = finiteNumber(result['durationMs'])
  return {
    providerId,
    status,
    counts,
    failures,
    failuresTruncated,
    ...(outputTail === undefined ? {} : { outputTail, outputTailTruncated }),
    ...(durationMs === undefined ? {} : { durationMs }),
    truncated: state.truncated || failuresTruncated,
    ...(failure === undefined ? {} : { failure }),
  }
}

/**
 * 人类命令专用测试运行记录存储。
 *
 * 公开给测试与命令层；插件在 `apply()` 内为每个实例创建一份并传入
 * `runIdeCommand()`，因此正常卸载时会取消进行中的运行并清空记录。
 */
export class IdeTestRunStore {
  private readonly records = new Map<string, RunRecord>()
  private readonly maxRecordsPerSession: number
  private readonly now: () => number

  /**
   * @param options - 容量与时钟（默认每会话 50 条、`Date.now`）。
   */
  constructor(options: IdeTestRunStoreOptions = {}) {
    const rawMax = options.maxRecordsPerSession
    this.maxRecordsPerSession =
      typeof rawMax === 'number' && Number.isFinite(rawMax)
        ? Math.max(1, Math.floor(rawMax))
        : IDE_MAX_TEST_RECORDS_PER_SESSION
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * 启动一次异步测试运行：立即返回 `runId`（= `testRun.requestId`），不等待结果。
   * 同步抛错 → 可读 failure（不登记记录）；异步失败 / reject → 记录为 failed。
   */
  start(
    service: IdeTestService,
    scope: IdeWorkspaceScope,
    providerId: string,
    items: readonly string[],
  ): IdeTestRunStartValue {
    const sessionId = sessionIdOf(scope)
    this.evictForSession(sessionId)
    if (this.countForSession(sessionId) >= this.maxRecordsPerSession) {
      return {
        ok: false,
        failure: {
          code: 'too-many-runs',
          message:
            `This session already has ${String(this.maxRecordsPerSession)} test-run record(s). ` +
            'Wait for running runs to finish before starting another; handles are kept for a bounded number of recent runs.',
        },
      }
    }
    const runId = `test-${randomUUID()}`
    const request: IdeTestRunInput = { providerId, items: [...items], requestId: runId }
    let pending: Promise<IdeTestRunOutcome>
    try {
      pending = Promise.resolve(service.testRun(scope, request))
    } catch (cause) {
      return {
        ok: false,
        failure: {
          code: 'start-failed',
          message: `Could not start the test run: ${clipPlain(messageOf(cause), 500)}`,
        },
      }
    }
    const record: RunRecord = {
      runId,
      sessionId,
      providerId,
      scope,
      status: 'running',
    }
    this.records.set(runId, record)
    // 后台继续；两个分支都接住，避免成为 unhandled rejection。
    void pending.then(
      (outcome) => {
        this.finish(record, outcome)
      },
      (cause: unknown) => {
        this.fail(record, cause)
      },
    )
    return { ok: true, runId, providerId, status: 'running', itemCount: items.length }
  }

  /** 本会话是否登记过该 `runId`（未知 / 跨会话 = false）。 */
  has(sessionId: string, rawRunId: string): boolean {
    const record = this.records.get(rawRunId)
    return record !== undefined && record.sessionId === sessionId
  }

  /** 查询状态 / 有界结果；未知与跨会话句柄返回可读 failure。 */
  result(sessionId: string, rawRunId: string): IdeTestRunValue {
    const runId = typeof rawRunId === 'string' ? rawRunId.trim() : ''
    if (runId === '') {
      return {
        ok: false,
        runId,
        failure: {
          code: 'invalid-run-id',
          message: 'runId must be a non-empty string returned by /ide test run.',
        },
      }
    }
    const displayRunId = clipPlain(runId, 200)
    const record = this.records.get(runId)
    if (record === undefined || record.sessionId !== sessionId) {
      return {
        ok: false,
        runId: displayRunId,
        failure: {
          code: 'unknown-run',
          message:
            `No test run "${displayRunId}" exists in this session. ` +
            'Start runs with /ide test run; handles are only visible in the session that started them and are kept for a bounded number of recent runs.',
        },
      }
    }
    if (record.status === 'running') {
      return { ok: true, runId: record.runId, providerId: record.providerId, status: 'running' }
    }
    if (record.summary === undefined) {
      return {
        ok: true,
        runId: record.runId,
        providerId: record.providerId,
        status: record.status,
        counts: emptyCounts(),
        failures: [],
        failuresTruncated: false,
        truncated: false,
      }
    }
    return { ok: true, runId: record.runId, ...record.summary }
  }

  /**
   * 取消同一会话里登记过且仍在进行的一次运行。
   * 未知 / 跨会话句柄 → 可读 failure（不调用服务）；已结束 → `cancelled:false`
   * 并带回当前状态；已向服务发出中止 → `cancelled:true`（最终状态以 result 为准）。
   */
  async cancel(
    service: IdeTestService,
    sessionId: string,
    rawRunId: string,
  ): Promise<IdeTestCancelValue> {
    const runId = typeof rawRunId === 'string' ? rawRunId.trim() : ''
    if (runId === '') {
      return {
        ok: false,
        cancelled: false,
        failure: {
          code: 'invalid-run-id',
          message: 'runId must be a non-empty string returned by /ide test run.',
        },
      }
    }
    const displayRunId = clipPlain(runId, 200)
    const record = this.records.get(runId)
    if (record === undefined || record.sessionId !== sessionId) {
      return {
        ok: false,
        cancelled: false,
        failure: {
          code: 'unknown-run',
          message:
            `No test run "${displayRunId}" exists in this session. ` +
            'Start runs with /ide test run; handles are only visible in the session that started them and are kept for a bounded number of recent runs.',
        },
      }
    }
    if (record.status !== 'running') {
      return { ok: true, cancelled: false, status: record.status }
    }
    try {
      const result = await service.testCancel(record.scope, record.runId)
      return { ok: true, cancelled: result?.cancelled === true, status: record.status }
    } catch (cause) {
      return {
        ok: false,
        cancelled: false,
        status: record.status,
        failure: {
          code: 'cancel-failed',
          message: `Could not cancel the test run: ${clipPlain(messageOf(cause), 500)}`,
        },
      }
    }
  }

  /**
   * 取消所有进行中的记录并清空表（插件卸载 / scope 销毁时调用）。
   * 取消失败不阻塞清理；后台 Promise 仍会 settle，但记录已清空。
   */
  dispose(service?: IdeTestService | undefined): void {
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

  private finish(record: RunRecord, outcome: IdeTestRunOutcome): void {
    if (record.settledAt !== undefined) return
    record.settledAt = this.now()
    const rawOutcome: unknown = outcome
    const result =
      isRecord(rawOutcome) && isRecord(rawOutcome['result']) ? rawOutcome['result'] : undefined
    if (result === undefined || typeof result['status'] !== 'string') {
      record.status = 'failed'
      record.summary = emptySummary(record.providerId, 'failed', {
        code: 'invalid-response',
        message: 'The test run returned no result.',
      })
      return
    }
    const resultStatus = result['status']
    record.status =
      result['cancelled'] === true || resultStatus === 'cancelled'
        ? 'cancelled'
        : resultStatus === 'failed'
          ? 'failed'
          : 'done'
    const rawProviderId = isRecord(rawOutcome) ? rawOutcome['providerId'] : undefined
    const providerId =
      typeof rawProviderId === 'string' && rawProviderId.trim() !== ''
        ? rawProviderId.trim()
        : record.providerId
    record.summary = summarizeResult(providerId, record.status, result)
  }

  private fail(record: RunRecord, cause: unknown): void {
    if (record.settledAt !== undefined) return
    record.settledAt = this.now()
    const aborted = cause instanceof Error && cause.name === 'AbortError'
    record.status = aborted ? 'cancelled' : 'failed'
    record.summary = emptySummary(record.providerId, record.status, {
      code: aborted ? 'cancelled' : 'run-failed',
      message: clipPlain(messageOf(cause), IDE_MAX_TEST_MESSAGE_CHARS),
    })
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
    if (count < this.maxRecordsPerSession) return
    for (const [runId, record] of this.records) {
      if (count < this.maxRecordsPerSession) break
      if (record.sessionId !== sessionId || record.status === 'running') continue
      this.records.delete(runId)
      count -= 1
    }
  }
}
