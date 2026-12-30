/**
 * Language Platform v2 —— 统一错误封装（ADR-0035）。
 *
 * v1 的固定 7 个语言服务失败码被替换为通用形状：
 * `{ providerId?, domain, code, message, logTail? }`。各角色定义稳定 code；
 * 内核只负责归一、补 providerId 与日志尾，不猜语言。
 */
import type { ProviderId } from './ids.js'

/** 失败域（开放字符串，常见值如下）。 */
export type ProviderErrorDomain =
  | 'manifest'
  | 'registration'
  | 'resolution'
  | 'feature'
  | 'execution'
  | 'lsp'
  | 'dap'
  | 'test'
  | 'knowledge'
  | 'settings'
  | 'workspace-edit'
  | 'permission'
  | 'lifecycle'
  | (string & {})

/** 统一失败形状。 */
export interface ProviderFailure {
  readonly providerId?: ProviderId
  readonly domain: ProviderErrorDomain
  readonly code: string
  readonly message: string
  readonly logTail?: string
  readonly cause?: unknown
}

/** 稳定错误码（各角色可追加）。 */
export const PROVIDER_ERROR_CODES = Object.freeze({
  unsupported: 'unsupported',
  cancelled: 'cancelled',
  timeout: 'timeout',
  providerFailed: 'provider-failed',
  invalidRequest: 'invalid-request',
  invalidResponse: 'invalid-response',
  permissionDenied: 'permission-denied',
  versionUnsupported: 'version-unsupported',
  manifestInvalid: 'manifest-invalid',
  registrationConflict: 'registration-conflict',
  notFound: 'not-found',
  ambiguous: 'ambiguous',
  executionFailed: 'execution-failed',
  workspaceEditConflict: 'workspace-edit-conflict',
} as const)

/** 带结构化失败信息的 Error。 */
export class ProviderError extends Error {
  readonly failure: ProviderFailure

  constructor(failure: ProviderFailure) {
    super(failure.message)
    this.name = 'ProviderError'
    this.failure = failure
  }
}

/** 判断值是否是 ProviderFailure。 */
export function isProviderFailure(value: unknown): value is ProviderFailure {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.domain === 'string' &&
    typeof record.code === 'string' &&
    typeof record.message === 'string'
  )
}

/** 构造一个 ProviderFailure（浅拷贝，避免调用方后续修改）。 */
export function providerFailure(failure: ProviderFailure): ProviderFailure {
  return { ...failure }
}

/** 构造一个 ProviderError。 */
export function providerError(failure: ProviderFailure): ProviderError {
  return new ProviderError(failure)
}

/**
 * 把任意抛错归一成 ProviderFailure。
 *
 * - 已经是 ProviderFailure / ProviderError：保留原字段，缺失的 providerId 用 fallback 补；
 * - 其它 Error：message 取 error.message，cause 保留；
 * - 非 Error：String(value)。
 */
export function failureOf(
  error: unknown,
  fallback: { readonly domain: ProviderErrorDomain; readonly code: string; readonly providerId?: ProviderId },
): ProviderFailure {
  if (error instanceof ProviderError) {
    return {
      ...error.failure,
      ...(error.failure.providerId === undefined && fallback.providerId !== undefined
        ? { providerId: fallback.providerId }
        : {}),
    }
  }
  if (isProviderFailure(error)) {
    return {
      ...error,
      ...(error.providerId === undefined && fallback.providerId !== undefined
        ? { providerId: fallback.providerId }
        : {}),
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    domain: fallback.domain,
    code: fallback.code,
    message,
    ...(fallback.providerId === undefined ? {} : { providerId: fallback.providerId }),
    ...(error instanceof Error ? { cause: error } : {}),
  }
}

/** 判断失败是否由取消引起。 */
export function isCancellationFailure(failure: ProviderFailure): boolean {
  return failure.code === PROVIDER_ERROR_CODES.cancelled
}

/** 判断失败是否由超时引起。 */
export function isTimeoutFailure(failure: ProviderFailure): boolean {
  return failure.code === PROVIDER_ERROR_CODES.timeout
}
