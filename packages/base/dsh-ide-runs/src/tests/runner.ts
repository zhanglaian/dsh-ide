/**
 * runs 的测试角色适配层（`TestProvider` → Tests 工具窗的线上契约）。
 *
 * 职责边界：
 * - **只转发**：发现 / 运行都调 `RoleGateway.testDiscover` / `testRun`，不自己
 *   spawn、不读盘、不拼命令、不按语言分支（Python / Java / TypeScript 的 provider
 *   走同一套）；provider 解析、启用/健康校验、`process.exec` 权限全部留在
 *   RoleGateway（与运行 / 构建共享同一条执行授权链）。
 * - **root 只来自调用方给的会话作用域**（`WorkspaceFileScope.workspaceRoot`）；
 *   请求体里没有 root / cwd / command 字段，客户端无法指定任意目录或命令。
 * - **映射**：给发现树的每一级补 `providerId`（客户端按 provider 分树 / 分结果），
 *   丢弃形状不对的项 / 结果 / 诊断（容忍第三方 provider 的脏输出，不让整个面板崩）。
 * - **失败可读**：provider 级异常（权限不足、provider 不存在、超时、取消）在这里
 *   归一成 `TestRunResult`（`failed` / `cancelled` + `failure.message`），仍返回
 *   `TestRunOutcome` 而不是抛到线缆上 —— 客户端总能展示一句人话。
 * - **取消**：按 `(sessionId, requestId)` 保存 AbortController；`testCancel` 只中止
 *   同一会话里确实由本服务发起、仍在进行的那次运行（不会跨会话 / 误杀已完成）。
 *
 * 并发约束：同一会话内同一个 active `requestId` 拒绝重复；无 `requestId` 的运行
 * 不可取消（仍受 provider / 执行器超时保护）。一次只能取消已登记的运行。
 */
import type {
  Position,
  ProviderFailure,
  ProviderId,
  Range,
  TestDiscoverRequest,
  TestItem,
  TestResult,
  TestRunRequest,
  TestRunResult,
  TestStatus,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  TestCancelResult,
  TestDiscoveryView,
  TestDiscoverInput,
  TestIssueView,
  TestItemView,
  TestProviderView,
  TestRunInput,
  TestRunOutcome,
} from './contract.js'

/** RoleGateway 中本模块消费的最小结构面（不 import languages 运行时）。 */
export interface TestGatewayLike {
  testDiscover(request: TestDiscoverRequest): Promise<{
    readonly items: readonly { readonly providerId: string; readonly items: readonly TestItem[] }[]
    readonly issues: readonly { readonly providerId?: string; readonly code: string; readonly message: string }[]
  }>
  testRun(
    providerId: string,
    request: TestRunRequest,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<{ readonly providerId: string; readonly result: TestRunResult }>
}

/** 语言平台的 provider 查找面（只读 descriptor.name 作展示名）。 */
export interface TestProviderLookup {
  provider?(providerId: string): { readonly descriptor?: { readonly name?: string } } | undefined
  /** 全部已注册 provider 的只读列表（用来枚举 test provider 覆盖的语言）。 */
  providers?():
    | readonly {
        readonly descriptor?: {
          readonly role?: string
          readonly languages?: readonly string[]
        }
      }[]
    | undefined
}

const TEST_STATUSES: readonly TestStatus[] = ['queued', 'running', 'passed', 'failed', 'skipped', 'cancelled']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 线上的 providerId 已由 provider 注册 / 网关校验；这里只收窄类型，不改变取值。 */
function providerIdOf(value: unknown): ProviderId | undefined {
  const text = nonEmptyString(value)
  return text === undefined ? undefined : (text as ProviderId)
}

function statusOf(value: unknown): TestStatus | undefined {
  return typeof value === 'string' && (TEST_STATUSES as readonly string[]).includes(value)
    ? (value as TestStatus)
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function positionOf(raw: unknown): Position | undefined {
  if (!isRecord(raw)) return undefined
  const line = finiteNumber(raw['line'])
  const character = finiteNumber(raw['character'])
  if (line === undefined || character === undefined || line < 0 || character < 0) return undefined
  return { line: Math.floor(line), character: Math.floor(character) }
}

function rangeOf(raw: unknown): Range | undefined {
  if (!isRecord(raw)) return undefined
  const start = positionOf(raw['start'])
  const end = positionOf(raw['end'])
  if (start === undefined || end === undefined) return undefined
  return { start, end }
}

/** 线上可安全序列化的失败（剥掉 `cause` 等非 JSON 字段）。 */
function failureViewOf(raw: unknown): ProviderFailure | undefined {
  if (!isRecord(raw)) return undefined
  const domain = nonEmptyString(raw['domain']) ?? 'execution'
  const code = nonEmptyString(raw['code']) ?? 'provider-failed'
  const message = nonEmptyString(raw['message']) ?? 'The test provider failed.'
  const providerId = providerIdOf(raw['providerId'])
  const logTail = stringOf(raw['logTail'])
  return {
    domain,
    code,
    message,
    ...(providerId === undefined ? {} : { providerId }),
    ...(logTail === undefined ? {} : { logTail }),
  }
}

/**
 * 把 provider 返回的树项投影成线上 `TestItemView`（递归；每个节点带 providerId）。
 * 只保留已知字段、丢弃缺 id 的项；`seen` 防止恶意 / 意外的循环引用。
 */
function itemViewOf(
  providerId: string,
  raw: unknown,
  seen: Set<object>,
): TestItemView | undefined {
  if (!isRecord(raw) || seen.has(raw)) return undefined
  const id = nonEmptyString(raw['id'])
  if (id === undefined) return undefined
  seen.add(raw)
  const label = nonEmptyString(raw['label']) ?? id
  const kind = nonEmptyString(raw['kind'])
  const uri = nonEmptyString(raw['uri'])
  const range = rangeOf(raw['range'])
  const rawChildren = Array.isArray(raw['children']) ? raw['children'] : []
  const children: TestItemView[] = []
  for (const child of rawChildren) {
    const view = itemViewOf(providerId, child, seen)
    if (view !== undefined) children.push(view)
  }
  return {
    providerId,
    id,
    label,
    ...(kind === undefined ? {} : { kind }),
    ...(uri === undefined ? {} : { uri }),
    ...(range === undefined ? {} : { range }),
    ...(raw['debug'] === true ? { debug: true } : {}),
    ...(children.length === 0 ? {} : { children }),
  }
}

function itemViewsOf(providerId: string, raw: unknown): readonly TestItemView[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<object>()
  const out: TestItemView[] = []
  for (const entry of raw) {
    const view = itemViewOf(providerId, entry, seen)
    if (view !== undefined) out.push(view)
  }
  return out
}

function issueViewsOf(raw: readonly unknown[] | undefined): readonly TestIssueView[] {
  if (!Array.isArray(raw)) return []
  const out: TestIssueView[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const message = nonEmptyString(entry['message'])
    if (message === undefined) continue
    const providerId = nonEmptyString(entry['providerId'])
    const code = nonEmptyString(entry['code']) ?? 'provider-failed'
    out.push({ code, message, ...(providerId === undefined ? {} : { providerId }) })
  }
  return out
}

/**
 * 从平台已注册的 provider 里枚举 test provider 覆盖的语言（保持注册顺序去重）。
 *
 * RoleGateway.testDiscover 在**不传 languageId** 时按 shared 解析器只返回
 * workspace 作用域的 provider —— 语言作用域的（如 `python#test`）会被跳过。
 * Tests 窗不知道也不该猜用户装了哪些语言，所以 runs 这里按平台公开的 provider
 * 描述符逐语言调用网关再合并；客户端不用传 languageId。
 * @param platform - 语言平台查找面（可缺席）。
 * @returns 语言 id 列表。
 */
function testLanguagesOf(platform: TestProviderLookup | undefined): readonly string[] {
  if (typeof platform?.providers !== 'function') return []
  let entries: ReturnType<NonNullable<TestProviderLookup['providers']>>
  try {
    entries = platform.providers()
  } catch {
    return []
  }
  if (!Array.isArray(entries)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const descriptor = entry?.descriptor
    if (descriptor?.role !== 'test' || !Array.isArray(descriptor.languages)) continue
    for (const languageId of descriptor.languages) {
      if (typeof languageId !== 'string' || languageId === '' || seen.has(languageId)) continue
      seen.add(languageId)
      out.push(languageId)
    }
  }
  return out
}

function testResultViewOf(raw: unknown): TestResult | undefined {
  if (!isRecord(raw)) return undefined
  const id = nonEmptyString(raw['id'])
  if (id === undefined) return undefined
  const status = statusOf(raw['status']) ?? 'failed'
  const durationMs = finiteNumber(raw['durationMs'])
  const message = nonEmptyString(raw['message'])
  const outputTail = stringOf(raw['outputTail'])
  const rawLocation = raw['location']
  let location: TestResult['location']
  if (isRecord(rawLocation)) {
    const uri = nonEmptyString(rawLocation['uri'])
    const range = rangeOf(rawLocation['range'])
    if (uri !== undefined && range !== undefined) location = { uri, range }
  }
  const failure = failureViewOf(raw['failure'])
  return {
    id,
    status,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(message === undefined ? {} : { message }),
    ...(outputTail === undefined ? {} : { outputTail }),
    ...(location === undefined ? {} : { location }),
    ...(failure === undefined ? {} : { failure }),
  }
}

/** provider 的 `TestRunResult` → 线上安全形状（缺失 / 非法字段归一）。 */
function resultViewOf(raw: unknown): TestRunResult {
  if (!isRecord(raw)) {
    return {
      status: 'failed',
      results: [],
      failure: { domain: 'test', code: 'invalid-response', message: 'The test provider returned no run result.' },
    }
  }
  const results: TestResult[] = []
  if (Array.isArray(raw['results'])) {
    for (const entry of raw['results']) {
      const view = testResultViewOf(entry)
      if (view !== undefined) results.push(view)
    }
  }
  const status = statusOf(raw['status']) ?? (results.some((entry) => entry.status === 'failed') ? 'failed' : 'passed')
  const durationMs = finiteNumber(raw['durationMs'])
  const outputTail = stringOf(raw['outputTail'])
  const failure = failureViewOf(raw['failure'])
  return {
    status,
    results,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(outputTail === undefined ? {} : { outputTail }),
    ...(raw['cancelled'] === true ? { cancelled: true } : {}),
    ...(failure === undefined ? {} : { failure }),
  }
}

/** 把未知抛出物归一成失败对象（保留 ProviderError 的 domain / code / logTail）。 */
function failureOfUnknown(cause: unknown, providerId: string): ProviderFailure {
  if (isRecord(cause)) {
    const nested = cause['failure']
    if (isRecord(nested)) {
      const failure = failureViewOf(nested)
      if (failure !== undefined) {
        return {
          ...failure,
          providerId: failure.providerId ?? providerIdOf(nested['providerId']) ?? (providerId as ProviderId),
        }
      }
    }
  }
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  const name = cause instanceof Error ? cause.name : ''
  const cancelled = name === 'AbortError'
  return {
    providerId: providerId as ProviderId,
    domain: 'execution',
    code: cancelled ? 'cancelled' : 'provider-failed',
    message:
      message.trim() === ''
        ? cancelled
          ? `The test run for provider "${providerId}" was cancelled.`
          : `Provider "${providerId}" failed to run tests.`
        : message,
  }
}

/** 没有网关 / 网关直接抛错时的可展示结果（不抛到线缆上）。 */
export function failedTestOutcome(
  providerId: string,
  message: string,
  requestId?: string,
): TestRunOutcome {
  return {
    providerId,
    result: {
      status: 'failed',
      results: [],
      failure: { providerId: providerId as ProviderId, domain: 'execution', code: 'provider-failed', message },
    },
    ...(requestId === undefined ? {} : { requestId }),
  }
}

/**
 * 单个运行令牌的取消结果。
 */
function outcomeOfFailure(
  providerId: string,
  cause: unknown,
  requestId: string | undefined,
): TestRunOutcome {
  const failure = failureOfUnknown(cause, providerId)
  const cancelled = failure.code === 'cancelled'
  const result: TestRunResult = {
    status: cancelled ? 'cancelled' : 'failed',
    results: [],
    ...(cancelled ? { cancelled: true } : {}),
    ...(failure.logTail === undefined ? {} : { outputTail: failure.logTail }),
    failure,
  }
  return { providerId, result, ...(requestId === undefined ? {} : { requestId }) }
}

interface ParsedRunInput {
  readonly providerId: string
  readonly items: readonly string[]
  readonly requestId?: string
}

function parseRunInput(input: unknown): ParsedRunInput {
  if (!isRecord(input)) throw new Error('testRun requires a request object.')
  const providerId = nonEmptyString(input['providerId'])
  if (providerId === undefined) throw new Error('testRun requires a non-empty providerId.')
  const rawItems = input['items']
  if (!Array.isArray(rawItems)) throw new Error('testRun.items must be an array of test item ids.')
  const items: string[] = []
  const seen = new Set<string>()
  for (const entry of rawItems) {
    if (typeof entry !== 'string') throw new Error('testRun.items must be an array of strings.')
    if (entry.trim() === '' || seen.has(entry)) continue
    seen.add(entry)
    items.push(entry)
  }
  let requestId: string | undefined
  const rawRequestId = input['requestId']
  if (rawRequestId !== undefined && rawRequestId !== null) {
    if (typeof rawRequestId !== 'string') throw new Error('testRun.requestId must be a string when provided.')
    const trimmed = rawRequestId.trim()
    if (trimmed === '') throw new Error('testRun.requestId must not be empty when provided.')
    requestId = trimmed
  }
  return { providerId, items, ...(requestId === undefined ? {} : { requestId }) }
}

function parseDiscoverInput(input: unknown): { readonly uri?: string; readonly languageId?: string } {
  if (input === undefined || input === null) return {}
  // 便捷形态：第二个参数直接给 uri 字符串（等价于 `{ uri }`）。
  if (typeof input === 'string') {
    return input.trim() === '' ? {} : { uri: input }
  }
  if (!isRecord(input)) throw new Error('testDiscover requires a request object.')
  const rawUri = input['uri']
  if (rawUri !== undefined && typeof rawUri !== 'string') throw new Error('testDiscover.uri must be a string.')
  const rawLanguage = input['languageId']
  if (rawLanguage !== undefined && typeof rawLanguage !== 'string') {
    throw new Error('testDiscover.languageId must be a string.')
  }
  const uri = typeof rawUri === 'string' && rawUri.trim() !== '' ? rawUri : undefined
  const languageId =
    typeof rawLanguage === 'string' && rawLanguage.trim() !== '' ? rawLanguage.trim() : undefined
  return {
    ...(uri === undefined ? {} : { uri }),
    ...(languageId === undefined ? {} : { languageId }),
  }
}

/**
 * 测试发现 + 运行 + 取消的协调器（一个 RunsService 实例一份）。
 *
 * 无状态部分（发现 / 运行映射）也是公开方法，单测可不起 Cordis。
 */
export class TestRunCoordinator {
  /**
   * 进行中的可取消运行：key = `sessionId\0requestId` → AbortController。
   *
   * 只登记带 `requestId` 的运行；`testCancel` 只能命中这里登记的项。
   */
  private readonly active = new Map<string, AbortController>()

  private keyOf(sessionId: string, requestId: string): string {
    return `${sessionId}\u0000${requestId}`
  }

  /**
   * 发现测试：跨 provider 合并（经 RoleGateway；单个 provider 失败以 issue 返回）。
   * @param gateway - 角色网关（只消费 testDiscover）。
   * @param platform - 语言平台（只读 descriptor.name 作为展示名；可缺席）。
   * @param root - 会话解析出的工作区根（绝对路径）。
   * @param input - 可选 uri / languageId。
   * @returns 按 provider 分组、每个节点带 providerId 的树 + 诊断。
   */
  async discover(
    gateway: TestGatewayLike,
    platform: TestProviderLookup | undefined,
    root: string,
    input?: TestDiscoverInput | string,
  ): Promise<TestDiscoveryView> {
    const parsed = parseDiscoverInput(input)
    const base: TestDiscoverRequest = {
      root,
      ...(parsed.uri === undefined ? {} : { uri: parsed.uri }),
    }
    /*
     * 显式 languageId → 只查该语言（网关语义）；否则：
     * - 一次不带 languageId 的调用收 workspace 作用域 provider；
     * - 按平台里 test provider 声明的语言逐个调用（收语言作用域 provider）。
     * 平台没有 providers()（旧宿主 / 最小替身）时退回单次不带 languageId 的调用。
     */
    const languages =
      parsed.languageId === undefined ? testLanguagesOf(platform) : []
    const requests: TestDiscoverRequest[] =
      parsed.languageId !== undefined
        ? [{ ...base, languageId: parsed.languageId }]
        : languages.length === 0
          ? [base]
          : [base, ...languages.map((languageId) => ({ ...base, languageId }))]
    const providers: TestProviderView[] = []
    const seenProviders = new Set<string>()
    const issues: TestIssueView[] = []
    const seenIssues = new Set<string>()
    for (const request of requests) {
      const found = await gateway.testDiscover(request)
      const groups = Array.isArray(found?.items) ? found.items : []
      for (const group of groups) {
        if (!isRecord(group)) continue
        const providerId = nonEmptyString(group['providerId'])
        if (providerId === undefined || seenProviders.has(providerId)) continue
        seenProviders.add(providerId)
        const label = nonEmptyString(platform?.provider?.(providerId)?.descriptor?.name)
        providers.push({
          providerId,
          ...(label === undefined ? {} : { label }),
          items: itemViewsOf(providerId, group['items']),
        })
      }
      for (const issue of issueViewsOf(found?.issues)) {
        const key = `${issue.providerId ?? ''}\u0000${issue.code}\u0000${issue.message}`
        if (seenIssues.has(key)) continue
        seenIssues.add(key)
        issues.push(issue)
      }
    }
    return { providers, issues }
  }

  /**
   * 运行一个 provider 的指定测试项（经 RoleGateway.testRun；执行端口与权限由网关注入）。
   *
   * 抛出的只有**请求本身非法** / 同会话重复 requestId（可读 Error）；provider 级失败
   * （权限 / 不存在 / 超时 / 取消 / 执行器异常）一律归一成 `TestRunOutcome` 返回。
   * @param gateway - 角色网关。
   * @param sessionId - 会话 id（仅用于取消令牌隔离；root 由调用方从会话作用域取）。
   * @param root - 工作区根。
   * @param input - providerId + item ids（空数组 = 该 provider 全部）+ 可选 requestId。
   * @returns providerId + TestRunResult。
   */
  async run(
    gateway: TestGatewayLike,
    sessionId: string,
    root: string,
    input: TestRunInput,
  ): Promise<TestRunOutcome> {
    const parsed = parseRunInput(input)
    const key = parsed.requestId === undefined ? undefined : this.keyOf(sessionId, parsed.requestId)
    if (key !== undefined && this.active.has(key)) {
      throw new Error(`A test run with request id "${String(parsed.requestId)}" is already in progress in this session.`)
    }
    const controller = new AbortController()
    if (key !== undefined) this.active.set(key, controller)
    try {
      let response: { readonly providerId: string; readonly result: TestRunResult }
      try {
        response = await gateway.testRun(
          parsed.providerId,
          { root, items: parsed.items },
          { signal: controller.signal },
        )
      } catch (cause) {
        return outcomeOfFailure(parsed.providerId, cause, parsed.requestId)
      }
      const result = resultViewOf(response?.result)
      const providerId = nonEmptyString(response?.providerId) ?? parsed.providerId
      return {
        providerId,
        result,
        ...(parsed.requestId === undefined ? {} : { requestId: parsed.requestId }),
      }
    } finally {
      if (key !== undefined && this.active.get(key) === controller) this.active.delete(key)
    }
  }

  /**
   * 中止同一会话里登记过的一次运行。
   * @param sessionId - 会话 id。
   * @param requestId - `testRun` 时客户端给的令牌。
   * @returns 确实找到并中止了进行中的运行时为 `{ cancelled: true }`。
   */
  cancel(sessionId: string, requestId: string): TestCancelResult {
    if (typeof requestId !== 'string' || requestId.trim() === '') return { cancelled: false }
    const controller = this.active.get(this.keyOf(sessionId, requestId.trim()))
    if (controller === undefined) return { cancelled: false }
    controller.abort()
    return { cancelled: true }
  }

  /** 中止全部登记中的运行（宿主卸载 / 测试清理用）。 */
  cancelAll(): void {
    for (const controller of [...this.active.values()]) controller.abort()
    this.active.clear()
  }
}
