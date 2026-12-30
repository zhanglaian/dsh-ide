/**
 * 跨包共享的模型路由与一次性文本生成辅助（Batch 3 H1）。
 *
 * 这是从 `dsh-ide-git` 提交信息生成里抽出的通用逻辑，不依赖具体领域：
 * - `pickModelRoute`：按「显式设置 → 会话当前模型 → 部署默认」选路由（含推理等级）；
 * - `sessionModelRoutesFromHost`：从宿主 `sessions` / `sessionProjections` /
 *   `agentDefaultModel` 读取会话路由与默认路由（结构类型，可缺省）；
 * - `oneShotText`：消费 `ctx.llm.stream()` 的文本增量与终态，处理超时/取消/
 *   `max-tokens` 部分输出；不传 `purpose`，不依赖具体适配器。
 *
 * 纯逻辑不 import `@deepseek-ai/dsh-llm`，避免让 shared 的客户端消费面绑定宿主类型。
 */

/** 一个可用的模型路由。 */
export interface AiModelRoute {
  readonly provider: string
  readonly model: string
  /** 适配器自己的推理等级 id（undefined = 不给，用适配器默认）。 */
  readonly reasoningEffort?: string | undefined
}

/** 路由是从哪儿来的（界面/日志可据此解释）。 */
export type AiModelRouteSource = 'configured' | 'session' | 'default'

/** 路由挑选的结果。 */
export interface PickedModelRoute {
  readonly route: AiModelRoute
  readonly source: AiModelRouteSource
}

/** 配置里的 provider/model：允许只填一半（填一半视为没配）。 */
export interface ConfiguredRoute {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
}

function effortOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? undefined : trimmed
}

function completeRoute(route: {
  provider?: string | undefined
  model?: string | undefined
  reasoningEffort?: string | undefined
}): AiModelRoute | undefined {
  const provider = route.provider
  const model = route.model
  if (provider === undefined || model === undefined) return undefined
  const p = provider.trim()
  const m = model.trim()
  if (p === '' || m === '') return undefined
  const effort = effortOrUndefined(route.reasoningEffort)
  return effort === undefined ? { provider: p, model: m } : { provider: p, model: m, reasoningEffort: effort }
}

/**
 * 按「设置 → 会话 → 部署默认」挑一个模型路由（含推理等级）。
 * 优先级不能反：用户显式设置的模型优先；设置留空时跟随会话，再退回部署默认。
 * 半配（只有 provider 或只有 model）视为这一层未配；推理等级不跨层套用。
 * @param input - 各层路由。
 * @returns 选中的路由与来源；都没有时 undefined。
 */
export function pickModelRoute(input: {
  readonly configured?: ConfiguredRoute | undefined
  readonly session?: AiModelRoute | undefined
  readonly fallback?: AiModelRoute | undefined
}): PickedModelRoute | undefined {
  const configured = completeRoute({
    provider: input.configured?.provider,
    model: input.configured?.model,
    reasoningEffort: input.configured?.reasoningEffort,
  })
  if (configured !== undefined) return { route: configured, source: 'configured' }
  const session = completeRoute({
    provider: input.session?.provider,
    model: input.session?.model,
    reasoningEffort: input.session?.reasoningEffort,
  })
  if (session !== undefined) return { route: session, source: 'session' }
  const fallback = completeRoute({
    provider: input.fallback?.provider,
    model: input.fallback?.model,
    reasoningEffort: input.fallback?.reasoningEffort,
  })
  if (fallback !== undefined) return { route: fallback, source: 'default' }
  return undefined
}

/** 宿主路由读取面（`ctx.get` 或测试替身）。 */
export interface ModelRouteServiceReader {
  get(name: string): unknown
}

/** 会话与部署默认模型路由（可缺席）。 */
export interface SessionModelRoutes {
  readonly session?: AiModelRoute
  readonly fallback?: AiModelRoute
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function selectionRoute(value: unknown): AiModelRoute | undefined {
  if (!isRecord(value)) return undefined
  const provider = value['provider']
  const model = value['model']
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  const effort = typeof value['reasoningEffort'] === 'string' ? value['reasoningEffort'] : undefined
  return completeRoute({ provider, model, reasoningEffort: effort })
}

/**
 * 从宿主服务读取当前会话模型与部署默认模型（全部可选，任何缺失/抛错都安静降级）。
 *
 * 优先级照官方会话控制器：`modelSelection` projection 的 `pending`（会话头部刚选、尚未发请求）
 * → `session.requestHeader()?.config`（上次真实请求）→ `agentDefaultModel.currentSelection()`（部署默认）。
 * `session` 只取前两步结果；`fallback` 单独返回部署默认。
 * @param reader - `ctx.get` 读取面。
 * @param sessionId - 会话 id。
 * @returns `{ session?, fallback? }`；无会话信息时可能为空对象。
 */
export function sessionModelRoutesFromHost(reader: ModelRouteServiceReader, sessionId: string): SessionModelRoutes {
  const out: { session?: AiModelRoute; fallback?: AiModelRoute } = {}
  try {
    const sessions = reader.get('sessions') as {
      get?: (id: string) => {
        requestHeader?: () => { config?: unknown } | undefined
      } | undefined
    } | undefined
    const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    if (session !== undefined) {
      let pending: unknown
      try {
        const projections = reader.get('sessionProjections') as {
          stateOf?: (target: unknown, key: string) => unknown
        } | undefined
        const state =
          typeof projections?.stateOf === 'function' ? projections.stateOf(session, 'modelSelection') : undefined
        pending = isRecord(state) ? state['pending'] : undefined
      } catch {
        pending = undefined
      }
      let logged: unknown
      try {
        const config = session.requestHeader?.()?.config
        logged = isRecord(config) ? config : undefined
      } catch {
        logged = undefined
      }
      const route = selectionRoute(pending) ?? selectionRoute(logged)
      if (route !== undefined) out.session = route
    }
  } catch {
    // optional route source
  }
  try {
    const defaults = reader.get('agentDefaultModel') as { currentSelection?: () => unknown } | undefined
    const fallback = typeof defaults?.currentSelection === 'function' ? selectionRoute(defaults.currentSelection()) : undefined
    if (fallback !== undefined) out.fallback = fallback
  } catch {
    // optional fallback
  }
  return out
}

/** 一次性文本生成默认超时（毫秒）。 */
export const DEFAULT_ONE_SHOT_TIMEOUT_MS = 90_000

/** 一次性文本生成默认最大输出 token。 */
export const DEFAULT_ONE_SHOT_MAX_TOKENS = 8192

export interface OneShotTextInput {
  /** `ctx.llm`（结构类型；只要求有 `stream(options)`）。 */
  readonly llm: unknown
  readonly route: AiModelRoute
  readonly prompt: string
  readonly sessionId: string
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
  readonly maxTokens?: number | undefined
}

export interface OneShotTextResult {
  readonly text: string
  /** 是否因 `max-tokens` 截断（非空部分输出可用）。 */
  readonly partial: boolean
}

/**
 * 调 `ctx.llm.stream()` 消费一次完整文本结果（不传 `purpose`）。
 *
 * 手工收集 `text-delta` 与 `finish`；适配器失败通常以终态 `finish.reason.kind=error/aborted`
 * 返回而不是抛异常，所以必须读终态。`max-tokens` 且已有文本时返回 `{partial:true}`；
 * 无文本或其它终态抛出可读 Error。超时/调用方取消通过 AbortSignal 传递。
 * @param input - 模型服务、路由、提示词、会话与限制。
 * @returns 模型原文与是否部分输出。
 */
export async function oneShotText(input: OneShotTextInput): Promise<OneShotTextResult> {
  const stream = (input.llm as { stream?: unknown } | undefined)?.stream
  if (typeof stream !== 'function') throw new Error('No model service is available')
  const timeoutMs = input.timeoutMs ?? DEFAULT_ONE_SHOT_TIMEOUT_MS
  const maxTokens = input.maxTokens ?? DEFAULT_ONE_SHOT_MAX_TOKENS
  const timeout = new AbortController()
  const timer = setTimeout(() => {
    timeout.abort(new Error(`Generation timed out (over ${String(timeoutMs / 1000)} s)`))
  }, timeoutMs)
  const onAbort = (): void => timeout.abort(input.signal?.reason)
  if (input.signal !== undefined) {
    if (input.signal.aborted) onAbort()
    else input.signal.addEventListener('abort', onAbort, { once: true })
  }
  const options = {
    provider: input.route.provider,
    model: input.route.model,
    ...(input.route.reasoningEffort === undefined ? {} : { reasoningEffort: input.route.reasoningEffort }),
    messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }],
    maxTokens,
    sessionId: input.sessionId,
    signal: timeout.signal,
  }
  try {
    let text = ''
    let finish: unknown
    const iterable = (stream as (this: unknown, options: unknown) => AsyncIterable<unknown>).call(input.llm, options)
    for await (const chunk of iterable) {
      if (!isRecord(chunk)) continue
      if (chunk['type'] === 'text-delta' && typeof chunk['text'] === 'string') text += chunk['text']
      else if (chunk['type'] === 'finish') finish = chunk['reason']
    }
    if (!isRecord(finish) || typeof finish['kind'] !== 'string') throw new Error('The model stream gave no finish reason')
    const kind = finish['kind']
    const failure = isRecord(finish['failure']) ? finish['failure'] : undefined
    switch (kind) {
      case 'stop':
        return { text, partial: false }
      case 'max-tokens':
        if (text.trim() === '') throw new Error('The model hit its token limit')
        return { text, partial: true }
      case 'tool-calls':
        throw new Error('The model unexpectedly requested a tool call')
      case 'error':
      case 'aborted':
        throw new Error(typeof failure?.['message'] === 'string' ? failure['message'] : 'The model call was interrupted')
      default:
        throw new Error(`Unknown model finish reason: ${kind}`)
    }
  } finally {
    clearTimeout(timer)
    if (input.signal !== undefined) input.signal.removeEventListener('abort', onAbort)
  }
}
