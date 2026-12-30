/**
 * Language Platform v2 —— 知识服务（W6）。
 *
 * 消费 `knowledge` 角色 provider：按请求的 `languageId` 与能力（`docs` / `context`）走
 * 内核角色解析器，按解析顺序调用 provider，把返回的 `KnowledgeEntry[]` 做边界校验、
 * 来源盖章、去重、limit 截断与 TTL 缓存。
 *
 * 边界：
 * - 本服务不做任何 IO；provider 在构造时由宿主用 `platform.portsFor(providerId)`
 *   注入按 manifest 权限裁剪后的端口，服务本身不向 provider 传递额外端口或权限。
 * - provider 返回的数据视为不可信输入：逐条校验后才进入结果；非法条目丢弃并记
 *   `invalid-entry` issue，单个 provider 抛错记 `provider-failed`，都不影响其它 provider。
 * - 只返回结构化、带来源的数据；不拼自然语言 prompt，不注册工具（工具在
 *   `knowledge-tool.ts`，由宿主入口按需注册）。
 * - `kind` 字段与能力名区分：能力是 `docs` / `context`（决定调用哪个方法），条目上的
 *   `kind` 是 `'doc' | 'package' | 'context' | ...` 这类内容分类。
 */
import type {
  KnowledgeContextRequest,
  KnowledgeDocsRequest,
  KnowledgeEntry,
  KnowledgeSource,
  LanguageId,
  ProviderCallContext,
  ProviderId,
  Range,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { isRange, isRoleProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { LanguagePlatform } from './kernel.js'

/** 知识服务选项。 */
export interface KnowledgeServiceOptions {
  /** 时钟（毫秒）；默认 `Date.now`。用于缓存 TTL 与缺失时间戳。 */
  readonly now?: () => number
  /** 缓存 TTL（毫秒）；默认 30_000；`0` 表示不缓存。 */
  readonly cacheTtlMs?: number
  /** 请求 limit 的封顶值；默认 50（最小 1）。 */
  readonly maxLimit?: number
  /** 服务日志回调（provider 的 ctx.log 会带 `[providerId]` 前缀转发到这里）。 */
  readonly log?: (level: 'debug' | 'info' | 'warn', message: string) => void
}

/** 一条知识查询问题（带 providerId 时表示归因到该 provider）。 */
export interface KnowledgeIssue {
  readonly providerId?: ProviderId
  readonly code: string
  readonly message: string
}

/**
 * 一次知识查询的结果。
 *
 * - `entries`：已校验、去重、截断后的条目（即使部分 provider 失败，也会返回可用条目）。
 * - `providers`：成功响应并参与本次查询的 provider（按解析顺序；失败或被跳过的不在列）。
 * - `issues`：provider 失败（`provider-failed`）与非法条目（`invalid-entry`）。
 * - `ok`：当且仅当 `issues` 为空；为 `false` 时 `entries` 仍可能是部分有效结果。
 */
export interface KnowledgeResult {
  readonly ok: boolean
  readonly entries: readonly KnowledgeEntry[]
  readonly issues: readonly KnowledgeIssue[]
  readonly providers: readonly ProviderId[]
}

type KnowledgeKind = 'docs' | 'context'

interface CacheEntry {
  readonly expiresAt: number
  readonly result: KnowledgeResult
}

const DEFAULT_CACHE_TTL_MS = 30_000
const DEFAULT_MAX_LIMIT = 50

/**
 * 知识服务：按语言 / 能力解析 `knowledge` provider 并聚合带来源的结构化条目。
 *
 * 同一服务实例内的缓存键为 `kind + root + languageId + query + uri + position + limit`
 * （limit 取截断后的有效值）。成功与部分失败（`ok: false`）的结果都会缓存到 TTL 到期，
 * 因此短时间内重复查询不会反复击打失败的 provider；`clearCache()` 可强制刷新。
 */
export class KnowledgeService {
  private readonly platform: LanguagePlatform
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private readonly maxLimit: number
  private readonly log: (level: 'debug' | 'info' | 'warn', message: string) => void
  private readonly cache = new Map<string, CacheEntry>()

  constructor(platform: LanguagePlatform, options: KnowledgeServiceOptions = {}) {
    this.platform = platform
    this.now = options.now ?? Date.now
    this.cacheTtlMs = normalizeTtl(options.cacheTtlMs)
    this.maxLimit = normalizeMaxLimit(options.maxLimit)
    this.log = options.log ?? (() => {})
  }

  /** 查询文档 / 包索引知识（能力名 `docs`）。 */
  docs(request: KnowledgeDocsRequest): Promise<KnowledgeResult> {
    return this.query('docs', request)
  }

  /** 查询源码位置相关的结构化上下文（能力名 `context`）。 */
  context(request: KnowledgeContextRequest): Promise<KnowledgeResult> {
    return this.query('context', request)
  }

  /** 清空全部缓存条目（测试 / 手动刷新用）。 */
  clearCache(): void {
    this.cache.clear()
  }

  private async query(
    kind: KnowledgeKind,
    request: KnowledgeDocsRequest | KnowledgeContextRequest,
  ): Promise<KnowledgeResult> {
    const limit = this.effectiveLimit(request.limit)
    const key = cacheKey(kind, request, limit)
    if (this.cacheTtlMs > 0) {
      const cached = this.cache.get(key)
      if (cached !== undefined) {
        if (cached.expiresAt > this.now()) {
          this.log('debug', `knowledge ${kind} cache hit`)
          return copyResult(cached.result)
        }
        this.cache.delete(key)
      }
    }
    const result = await this.collect(kind, request, limit)
    if (this.cacheTtlMs > 0) {
      this.cache.set(key, {
        expiresAt: this.now() + this.cacheTtlMs,
        result: copyResult(result),
      })
    }
    return copyResult(result)
  }

  private async collect(
    kind: KnowledgeKind,
    request: KnowledgeDocsRequest | KnowledgeContextRequest,
    limit: number,
  ): Promise<KnowledgeResult> {
    const resolution =
      request.languageId === undefined
        ? { capability: kind }
        : { languageId: request.languageId, capability: kind }
    const providerIds = this.platform.resolveRoleProviders('knowledge', resolution)
    const issues: KnowledgeIssue[] = []
    const entries: KnowledgeEntry[] = []
    const providers: ProviderId[] = []
    const seen = new Set<string>()
    const controller = new AbortController()
    const fallbackTimestamp = new Date(this.now()).toISOString()

    for (const providerId of providerIds) {
      const registered = this.platform.provider(providerId)
      if (registered === undefined) {
        issues.push({ providerId, code: 'provider-failed', message: 'provider is no longer registered' })
        continue
      }
      const implementation = registered.implementation
      if (implementation.role !== 'knowledge') {
        issues.push({
          providerId,
          code: 'provider-failed',
          message: `provider role "${implementation.role}" is not "knowledge"`,
        })
        continue
      }
      // 解析器已按能力过滤；这里再核对一次声明能力，防止规则变化时误调不支持的方法。
      const capabilities = isRoleProviderDescriptor(registered.descriptor)
        ? registered.descriptor.capabilities
        : []
      if (!capabilities.includes(kind)) {
        this.log('debug', `knowledge provider ${providerId} skipped: capability "${kind}" is not declared`)
        continue
      }

      // 多根工作区：调用上下文根即请求根，provider 用 ctx.root 作为 workspace 端口 root。
      const ctx: ProviderCallContext = {
        root: request.root,
        ...(request.languageId === undefined ? {} : { languageId: request.languageId }),
        providerId,
        signal: controller.signal,
        log: (level, message) => this.log(level, `[${providerId}] ${message}`),
      }

      let raw: unknown
      try {
        if (kind === 'docs') {
          const docs = implementation.docs
          if (typeof docs !== 'function') {
            issues.push({
              providerId,
              code: 'provider-failed',
              message: 'provider declares the "docs" capability but does not implement docs()',
            })
            continue
          }
          raw = await docs.call(implementation, request as KnowledgeDocsRequest, ctx)
        } else {
          const context = implementation.context
          if (typeof context !== 'function') {
            issues.push({
              providerId,
              code: 'provider-failed',
              message: 'provider declares the "context" capability but does not implement context()',
            })
            continue
          }
          raw = await context.call(implementation, request as KnowledgeContextRequest, ctx)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.log('warn', `knowledge provider ${providerId} failed: ${message}`)
        issues.push({ providerId, code: 'provider-failed', message })
        continue
      }

      if (!Array.isArray(raw)) {
        const described =
          raw === null ? 'null' : Array.isArray(raw) ? 'an array' : typeof raw === 'object' ? 'a non-array object' : typeof raw
        const message = `provider returned ${described} instead of an array of knowledge entries`
        this.log('warn', `knowledge provider ${providerId}: ${message}`)
        issues.push({ providerId, code: 'provider-failed', message })
        continue
      }

      providers.push(providerId)
      raw.forEach((candidate, index) => {
        const outcome = normalizeEntry(candidate, {
          providerId,
          languageId: request.languageId,
          timestamp: fallbackTimestamp,
        })
        if (!outcome.ok) {
          issues.push({ providerId, code: 'invalid-entry', message: `entry ${index}: ${outcome.reason}` })
          return
        }
        const key = entryKey(outcome.entry)
        if (seen.has(key)) return
        seen.add(key)
        entries.push(outcome.entry)
      })
    }

    return {
      ok: issues.length === 0,
      entries: entries.slice(0, limit),
      issues,
      providers,
    }
  }

  private effectiveLimit(requested: number | undefined): number {
    if (requested === undefined || !Number.isFinite(requested)) return this.maxLimit
    return Math.max(1, Math.min(Math.floor(requested), this.maxLimit))
  }
}

function normalizeTtl(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CACHE_TTL_MS
  return Math.max(0, value)
}

function normalizeMaxLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_LIMIT
  return Math.max(1, Math.floor(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type NormalizeOutcome =
  | { readonly ok: true; readonly entry: KnowledgeEntry }
  | { readonly ok: false; readonly reason: string }

function normalizeSource(value: unknown): { readonly ok: true; readonly source: KnowledgeSource } | { readonly ok: false; readonly reason: string } {
  if (!isRecord(value)) return { ok: false, reason: 'source must be an object' }
  if (value.kind === 'workspace' || value.kind === 'file') {
    if (typeof value.uri !== 'string' || value.uri.trim() === '') {
      return { ok: false, reason: `source "${value.kind}" needs a non-empty uri` }
    }
    return { ok: true, source: { kind: value.kind, uri: value.uri } }
  }
  if (value.kind === 'external') {
    if (typeof value.url !== 'string' || value.url.trim() === '') {
      return { ok: false, reason: 'source "external" needs a non-empty url' }
    }
    return { ok: true, source: { kind: 'external', url: value.url } }
  }
  return { ok: false, reason: 'source kind must be "workspace", "file" or "external"' }
}

function normalizeEntry(
  value: unknown,
  context: { readonly providerId: ProviderId; readonly languageId: LanguageId | undefined; readonly timestamp: string },
): NormalizeOutcome {
  if (!isRecord(value)) return { ok: false, reason: 'entry must be an object' }
  if (typeof value.title !== 'string' || value.title.trim() === '') {
    return { ok: false, reason: 'title must be a non-empty string' }
  }
  const source = normalizeSource(value.source)
  if (!source.ok) return source
  if (value.kind !== undefined && typeof value.kind !== 'string') {
    return { ok: false, reason: 'kind must be a string when present' }
  }
  let range: Range | undefined
  if (value.range !== undefined) {
    if (!isRange(value.range)) {
      return { ok: false, reason: 'range must be a valid 0-based range with start <= end' }
    }
    range = {
      start: { line: value.range.start.line, character: value.range.start.character },
      end: { line: value.range.end.line, character: value.range.end.character },
    }
  }
  for (const key of ['languageId', 'scope', 'content', 'uri', 'timestamp'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') {
      return { ok: false, reason: `${key} must be a string when present` }
    }
  }
  if (value.metadata !== undefined && !isRecord(value.metadata)) {
    return { ok: false, reason: 'metadata must be an object when present' }
  }

  // 来源一律盖成当前 canonical provider id，provider 自报的 providerId 不采用。
  const entry: KnowledgeEntry = {
    providerId: context.providerId,
    source: source.source,
    title: value.title,
    timestamp: typeof value.timestamp === 'string' ? value.timestamp : context.timestamp,
    scope: typeof value.scope === 'string' ? value.scope : (context.languageId ?? 'global'),
    ...(typeof value.languageId === 'string' ? { languageId: value.languageId } : {}),
    ...(typeof value.content === 'string' ? { content: value.content } : {}),
    ...(typeof value.uri === 'string' ? { uri: value.uri } : {}),
    ...(range === undefined ? {} : { range }),
    ...(typeof value.kind === 'string' ? { kind: value.kind } : {}),
    ...(isRecord(value.metadata) ? { metadata: { ...value.metadata } } : {}),
  }
  return { ok: true, entry }
}

/** 精确去重键：providerId + source(kind + uri/url) + uri? + range? + title。 */
function entryKey(entry: KnowledgeEntry): string {
  const source = entry.source
  return JSON.stringify([
    entry.providerId,
    source.kind,
    source.kind === 'external' ? source.url : source.uri,
    entry.uri ?? null,
    entry.range === undefined
      ? null
      : [
          entry.range.start.line,
          entry.range.start.character,
          entry.range.end.line,
          entry.range.end.character,
        ],
    entry.title,
  ])
}

function cacheKey(
  kind: KnowledgeKind,
  request: KnowledgeDocsRequest | KnowledgeContextRequest,
  limit: number,
): string {
  const contextRequest = request as KnowledgeContextRequest
  const position =
    contextRequest.position === undefined
      ? null
      : [contextRequest.position.line, contextRequest.position.character]
  return JSON.stringify([
    kind,
    request.root,
    request.languageId ?? null,
    request.query ?? null,
    contextRequest.uri ?? null,
    position,
    limit,
  ])
}

function copyEntry(entry: KnowledgeEntry): KnowledgeEntry {
  const source: KnowledgeSource =
    entry.source.kind === 'external'
      ? { kind: 'external', url: entry.source.url }
      : { kind: entry.source.kind, uri: entry.source.uri }
  return {
    ...entry,
    source,
    ...(entry.range === undefined
      ? {}
      : { range: { start: { ...entry.range.start }, end: { ...entry.range.end } } }),
    ...(entry.metadata === undefined ? {} : { metadata: { ...entry.metadata } }),
  }
}

function copyResult(result: KnowledgeResult): KnowledgeResult {
  return {
    ok: result.ok,
    entries: result.entries.map(copyEntry),
    issues: result.issues.map((issue) => ({
      code: issue.code,
      message: issue.message,
      ...(issue.providerId === undefined ? {} : { providerId: issue.providerId }),
    })),
    providers: [...result.providers],
  }
}
