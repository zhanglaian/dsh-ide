/**
 * Language Platform v2 —— 调试执行解析辅助（W5 / ADR-0035 §4.3、ADR-0036）。
 *
 * 一个调试场景（`DebugScenario`）只选一个 `debug-adapter`；本模块把「选择 + 校验 +
 * 调用适配器」收成一个入口，供后续调试会话编排消费：
 *
 * 1. 用内核 `platform.selectDebugAdapter(languageId, targetKind, explicitAdapter ??
 *    scenario.adapter)` 选适配器：显式指定不可用 → 失败且**不回退**；默认适配器 /
 *    单一候选照常选中；多个 auto 候选 → `ambiguous`；无候选 → `not-found`。
 * 2. 再经 `platform.provider()` / `platform.providerStatus()` 校验 provider 存在、角色是
 *    `debug-adapter`、启用且健康（防选择与调用之间的禁用/健康变化）。
 * 3. 调用优先级：`createBackend`（同进程后端，返回不透明句柄）优先于
 *    `resolveAdapter`（外部 DAP 启动规格）；返回 `undefined` → 不可用；
 *    抛错 → `provider-failed`（保留 ProviderError 原 domain/code，只补 providerId）。
 *    两者都没实现 → `unsupported`。
 * 4. 取消 / 超时：内部 `AbortController` + timer 与内核同一口径；
 *    `signal` 传给 provider 的 `ProviderCallContext`，外部取消 → `cancelled`，
 *    到点 → `timeout`。迟到的同进程后端会被 `dispose()`，不泄漏。
 *
 * **不启动真实调试会话**：本函数只解析出 `backend` 或 `launch`；会话状态机、DAP
 * 传输、断点 / 栈 / 变量与回收由后续调试编排负责（本函数不 import `runs`）。
 *
 * 日志：内核没有公开的 append-log 端口，`ctx.log(level, message)` 收集在本函数内，
 * 失败时作为 `failure.logTail` 带出（成功路径不返回日志）。
 */
import type {
  AdapterLaunchSpec,
  DebugAdapterProvider,
  DebugScenario,
  ProviderCallContext,
  ProviderFailure,
  ProviderId,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { failureOf } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { DebugBackendLike } from '@zhangzhian/dsh-ide-shared/debug'
import type { LanguagePlatform } from './kernel.js'

/** 解析一次调试执行所需的输入。 */
export interface DebugExecutionRequest {
  /** 工作区根（绝对路径）；原样成为 `ProviderCallContext.root`。 */
  readonly root: string
  /** 调试场景（launch / attach、目标与可选的场景内显式适配器）。 */
  readonly scenario: DebugScenario
  /** 调用方显式指定的适配器（优先于 `scenario.adapter`）；不可用时不回退。 */
  readonly explicitAdapter?: ProviderId
  /** 调用方取消信号。 */
  readonly signal?: AbortSignal
  /** 单次解析超时（毫秒）；非有限值 / 负数视为不超时。 */
  readonly timeoutMs?: number
}

/** 调试执行解析结果：同进程后端、外部 DAP 启动规格，或结构化失败。 */
export type DebugExecutionResolution =
  | {
      readonly ok: true
      readonly providerId: ProviderId
      readonly kind: 'backend'
      readonly backend: DebugBackendLike
    }
  | {
      readonly ok: true
      readonly providerId: ProviderId
      readonly kind: 'dap'
      readonly launch: AdapterLaunchSpec
    }
  | { readonly ok: false; readonly failure: ProviderFailure }

type AbortOutcome = 'timeout' | 'cancelled'

type CallRaceResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly outcome: AbortOutcome }

/**
 * 解析一个调试场景对应的执行方式（同进程后端或外部 DAP 启动规格）。
 *
 * @param platform - 语言平台内核（`LanguagePlatform`）；只调用其公开方法。
 * @param request - 场景、根目录、显式适配器、取消 / 超时。
 * @returns 选中的 providerId + backend / launch，或结构化 failure（不抛）。
 */
export async function resolveDebugExecution(
  platform: LanguagePlatform,
  request: DebugExecutionRequest,
): Promise<DebugExecutionResolution> {
  const scenario = request.scenario
  const explicit = request.explicitAdapter ?? scenario.adapter
  const selection = platform.selectDebugAdapter(scenario.languageId, scenario.targetKind, explicit)

  if (selection.kind === 'ambiguous') {
    return {
      ok: false,
      failure: {
        domain: 'resolution',
        code: 'ambiguous',
        message:
          `multiple debug adapters are available for language "${scenario.languageId}" and target "${scenario.targetKind}"` +
          ` (${selection.candidates.map((candidate) => candidate.id).join(', ')}); choose one explicitly`,
      },
    }
  }
  if (selection.kind === 'none') {
    return {
      ok: false,
      failure: {
        domain: 'resolution',
        code: 'not-found',
        message: `no debug adapter is registered for language "${scenario.languageId}" and target "${scenario.targetKind}"`,
      },
    }
  }
  if (selection.kind === 'error') {
    const code = selection.reason.includes('is not registered') ? 'not-found' : 'unsupported'
    return {
      ok: false,
      failure: {
        domain: 'resolution',
        code,
        message: selection.reason,
        ...(explicit === undefined ? {} : { providerId: explicit }),
      },
    }
  }

  const providerId = selection.provider.id
  const registered = platform.provider(providerId)
  if (registered === undefined) {
    return {
      ok: false,
      failure: {
        providerId,
        domain: 'resolution',
        code: 'not-found',
        message: `debug adapter "${providerId}" is not registered`,
      },
    }
  }
  if (registered.descriptor.role !== 'debug-adapter') {
    return {
      ok: false,
      failure: {
        providerId,
        domain: 'resolution',
        code: 'unsupported',
        message: `provider "${providerId}" is not a debug-adapter (role "${registered.descriptor.role}")`,
      },
    }
  }
  const status = platform.providerStatus(providerId)
  if (
    status === undefined ||
    !status.healthy ||
    status.state === 'disabled' ||
    status.state === 'failed' ||
    status.state === 'stopped'
  ) {
    return {
      ok: false,
      failure: {
        providerId,
        domain: 'resolution',
        code: 'unavailable',
        message:
          `debug adapter "${providerId}" is not enabled and healthy` +
          ` (state: ${status?.state ?? 'unknown'}, healthy: ${String(status?.healthy ?? false)})`,
      },
    }
  }

  const provider = registered.implementation as unknown as DebugAdapterProvider
  if (typeof provider.createBackend !== 'function' && typeof provider.resolveAdapter !== 'function') {
    return {
      ok: false,
      failure: {
        providerId,
        domain: 'debug',
        code: 'unsupported',
        message: `debug adapter "${providerId}" implements neither createBackend nor resolveAdapter`,
      },
    }
  }

  const external = request.signal
  const timeoutMs = request.timeoutMs
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const onExternalAbort = (): void => {
    controller.abort(external?.reason)
  }
  if (external !== undefined) {
    if (external.aborted) controller.abort(external.reason)
    else external.addEventListener('abort', onExternalAbort, { once: true })
  }
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
  }
  const outcome = (): AbortOutcome => (timedOut ? 'timeout' : 'cancelled')
  const logs: string[] = []
  const fail = (failure: ProviderFailure): DebugExecutionResolution => ({
    ok: false,
    failure:
      logs.length === 0 || failure.logTail !== undefined
        ? failure
        : { ...failure, logTail: logs.join('\n') },
  })

  try {
    if (controller.signal.aborted) {
      return fail(abortFailure(providerId, outcome(), timeoutMs))
    }
    const ctx: ProviderCallContext = {
      root: request.root,
      languageId: scenario.languageId,
      providerId,
      signal: controller.signal,
      log: (level, message) => {
        logs.push(`[${level}] ${message}`)
      },
    }
    const kind: 'backend' | 'dap' =
      typeof provider.createBackend === 'function' ? 'backend' : 'dap'
    let invocation: Promise<DebugBackendLike | AdapterLaunchSpec | undefined>
    try {
      invocation =
        provider.createBackend !== undefined
          ? provider.createBackend(scenario, ctx)
          : provider.resolveAdapter!(scenario, ctx)
      invocation = Promise.resolve(invocation)
    } catch (error) {
      return fail(failureOf(error, { domain: 'debug', code: 'provider-failed', providerId }))
    }

    let raced: CallRaceResult<DebugBackendLike | AdapterLaunchSpec | undefined>
    try {
      raced = await raceWithAbort(invocation, controller.signal, outcome)
    } catch (error) {
      return fail(failureOf(error, { domain: 'debug', code: 'provider-failed', providerId }))
    }
    if (!raced.ok) {
      /*
       * 取消 / 超时后 provider 仍可能迟到地交回 backend；此时结果已被丢弃，
       * 由这里负责回收，避免同进程后端（CDP / JDI / 浏览器）泄漏。只在真的
       * 中止后挂回收：成功路径不能提前 dispose 交还给会话的后端。
       */
      invocation.then(
        (value) => {
          if (value === undefined || kind !== 'backend') return
          try {
            ;(value as DebugBackendLike).dispose()
          } catch {
            // 迟到后端的回收失败不覆盖取消 / 超时结果。
          }
        },
        () => undefined,
      )
      return fail(abortFailure(providerId, raced.outcome, timeoutMs))
    }
    const value = raced.value
    if (value === undefined) {
      return fail({
        providerId,
        domain: 'debug',
        code: 'unavailable',
        message: `debug adapter "${providerId}" is not available for scenario "${scenario.id}"`,
      })
    }
    if (kind === 'backend') {
      return { ok: true, providerId, kind: 'backend', backend: value as DebugBackendLike }
    }
    return { ok: true, providerId, kind: 'dap', launch: value as AdapterLaunchSpec }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (external !== undefined) external.removeEventListener('abort', onExternalAbort)
  }
}

/** 取消 / 超时归一（与内核 `cancelled` / `timeout` 同码，domain 归调试）。 */
function abortFailure(
  providerId: ProviderId,
  outcome: AbortOutcome,
  timeoutMs: number | undefined,
): ProviderFailure {
  if (outcome === 'timeout') {
    return {
      providerId,
      domain: 'debug',
      code: 'timeout',
      message: `debug adapter "${providerId}" timed out${
        timeoutMs === undefined ? '' : ` after ${String(timeoutMs)}ms`
      }`,
    }
  }
  return {
    providerId,
    domain: 'debug',
    code: 'cancelled',
    message: `request to debug adapter "${providerId}" was cancelled`,
  }
}

/** 与内核 / 角色网关同形的取消竞速：中止后立即以 outcome 返回，挂起 promise 的拒绝被吞掉。 */
function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  outcome: () => AbortOutcome,
): Promise<CallRaceResult<T>> {
  return new Promise<CallRaceResult<T>>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      resolve({ ok: false, outcome: outcome() })
    }
    if (signal.aborted) {
      settled = true
      promise.then(
        () => undefined,
        () => undefined,
      )
      resolve({ ok: false, outcome: outcome() })
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve({ ok: true, value })
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
