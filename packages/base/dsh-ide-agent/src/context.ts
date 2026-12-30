/**
 * IDE 工作区事实上下文（Batch 3 F1）。
 *
 * 通过 `ctx.systemPrompt.context` 注入少量、稳定、可读的 IDE 事实：工作区根、
 * 语言服务状态摘要、测试 provider 数、构建系统/单元摘要、运行配置数。详细信息
 * 仍由工具按需查询，不把诊断、日志或打开文件全量灌进 prompt。
 *
 * 上下文回调是同步的，而构建检测/运行配置读取是异步的；因此这里采用「同步读缓存 +
 * 组装步骤触发后台刷新」：`system-prompt/assemble` 监听器只发起刷新、不阻塞本轮
 * 组装；下一次组装即可看到刷新后的构建/运行配置摘要。刷新失败按短 TTL 退避，
 * 不抛到组装链路。
 *
 * 上下文标记 `required: false`：宿主可以用运行时上下文抑制（或禁用本组件）隐藏它；
 * 默认对所有 Agent 可见。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { workspaceFileScopeOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import { resolveSessionRoot } from './session.js'
import type { IdeAgentLike, IdeServiceReader } from './types.js'

/** 上下文条目名（稳定标识）。 */
export const IDE_CONTEXT_NAME = 'dsh-ide:workspace-facts'

/** 上下文顺序（排在 working-directory / sandbox / subagent / harness / web 之后）。 */
export const IDE_CONTEXT_ORDER = 240

/** 单次注入的最大字符数。 */
export const IDE_CONTEXT_MAX_CHARS = 900

/** 构建/运行配置事实的成功缓存 TTL。 */
export const IDE_CONTEXT_REFRESH_TTL_MS = 5 * 60_000

/** 刷新失败后的短退避（避免每个步骤都重试昂贵的构建检测）。 */
export const IDE_CONTEXT_FAILURE_TTL_MS = 30_000

/** 缓存的最大会话条目数（简单的 FIFO 淘汰）。 */
export const IDE_CONTEXT_MAX_ENTRIES = 32

export interface IdeBuildSummary {
  readonly providerId: string
  readonly unitCount: number
  readonly shownUnits: readonly string[]
  readonly truncated: boolean
}

/** 可在同步上下文回调中读取的缓存事实。 */
export interface IdeContextFactsValue {
  readonly build?: IdeBuildSummary
  readonly runConfigCount?: number
}

export interface IdeContextFactsOptions {
  readonly now?: () => number
  readonly refreshTtlMs?: number
  readonly failureTtlMs?: number
  readonly maxEntries?: number
}

interface WorkingDirectoryLike {
  get?: (session: unknown) => string | undefined
  ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> | string
}

interface LanguageServersLike {
  listServers?: (input?: { root?: string; sessionId?: string }) => unknown
}

interface PlatformLike {
  providers?: () => readonly { descriptor?: { role?: string } }[]
}

interface BuildAgentLike {
  modules?: (input: { root: string; sessionId?: string }) => Promise<unknown>
}

interface RunsLike {
  launchList?: (scope: unknown) => Promise<{ configs?: readonly unknown[] }>
}

interface CacheEntry {
  value?: IdeContextFactsValue | undefined
  expiresAt: number
  inFlight?: Promise<void> | undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function sessionCwdOf(agent: IdeAgentLike | undefined): string | undefined {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : undefined
}

function sessionIdOf(agent: IdeAgentLike | undefined): string | undefined {
  const id = agent?.session?.header?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

function syncRootOf(reader: IdeServiceReader, agent: IdeAgentLike): string | undefined {
  let workingDirectory: WorkingDirectoryLike | undefined
  try {
    workingDirectory = reader.get('workingDirectory') as WorkingDirectoryLike | undefined
  } catch {
    workingDirectory = undefined
  }
  try {
    const fromService =
      typeof workingDirectory?.get === 'function' ? workingDirectory.get(agent.session) : undefined
    if (typeof fromService === 'string' && fromService.trim() !== '') return fromService
  } catch {
    // fall through to header.cwd
  }
  return sessionCwdOf(agent)
}

/** 去掉绝对路径前缀等噪声后保持一行可读。 */
function oneLine(value: string, max: number): string {
  return clip(value.replace(/\s+/gu, ' ').trim(), max)
}

/**
 * 生成同步可读的 IDE 事实文本。`agent` 缺失时返回空串（不注入）。
 * @param reader - 服务读取面（ctx.get）。
 * @param agent - 当前会话的 Agent。
 * @param value - 已缓存的异步事实（可缺席）。
 */
export function formatIdeContext(
  reader: IdeServiceReader,
  agent: IdeAgentLike,
  value: IdeContextFactsValue | undefined,
): string {
  const root = syncRootOf(reader, agent)
  if (root === undefined) return ''
  const sessionId = sessionIdOf(agent)
  const lines: string[] = [`IDE workspace facts (read-only; use IDE tools for details): workspace root: ${oneLine(root, 240)}`]

  try {
    const services = reader.get('devtoolsLanguageAgent') as LanguageServersLike | undefined
    if (typeof services?.listServers === 'function') {
      const result = services.listServers({ root, ...(sessionId === undefined ? {} : { sessionId }) })
      if (isRecord(result) && result['ok'] === true && Array.isArray(result['servers'])) {
        const counts: Record<string, number> = {}
        for (const server of result['servers']) {
          if (!isRecord(server)) continue
          const state = typeof server['state'] === 'string' ? server['state'] : 'unknown'
          counts[state] = (counts[state] ?? 0) + 1
        }
        const total = result['servers'].length
        if (total === 0) {
          lines.push('Language services: none registered')
        } else {
          const parts = Object.entries(counts)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([state, count]) => `${String(count)} ${state}`)
          lines.push(`Language services: ${parts.join(', ')} (${String(total)} total)`)
        }
      } else if (isRecord(result) && result['ok'] === false && typeof result['message'] === 'string') {
        lines.push(`Language services: unavailable (${oneLine(result['message'], 120)})`)
      }
    }
  } catch {
    // 上下文不能因服务查询失败而阻断组装
  }

  try {
    const platform = reader.get('devtoolsLanguagePlatform') as PlatformLike | undefined
    if (typeof platform?.providers === 'function') {
      const providers = platform.providers()
      let tests = 0
      for (const entry of providers) {
        if (entry?.descriptor?.role === 'test') tests += 1
      }
      lines.push(`Test providers: ${String(tests)}`)
    }
  } catch {
    // optional
  }

  if (value?.build !== undefined) {
    const build = value.build
    const units =
      build.shownUnits.length === 0
        ? ''
        : `: ${build.shownUnits.map((name) => oneLine(name, 60)).join(', ')}${build.unitCount > build.shownUnits.length || build.truncated ? ', …' : ''}`
    lines.push(`Build: ${oneLine(build.providerId, 80)} (${String(build.unitCount)} unit(s))${units}`)
  }
  if (value?.runConfigCount !== undefined) {
    lines.push(`Run configurations: ${String(value.runConfigCount)}`)
  }

  const text = lines.join('\n')
  return text.length <= IDE_CONTEXT_MAX_CHARS ? text : `${text.slice(0, IDE_CONTEXT_MAX_CHARS - 1)}…`
}

/**
 * IDE 上下文事实的缓存与刷新器。
 */
export interface IdeContextFacts {
  /** 同步生成当前会话的上下文文本。 */
  readonly text: (agent: IdeAgentLike) => string
  /** 触发一次后台刷新（已新鲜/进行中则不重复），可 await 用于测试。 */
  readonly ensureFresh: (agent: IdeAgentLike) => Promise<void>
}

/**
 * 创建 IDE 上下文事实读取/刷新器。
 * @param reader - 宿主 ctx 的服务读取面。
 * @param options - 时钟/TTL/容量（测试可注入）。
 */
export function createIdeContextFacts(reader: IdeServiceReader, options: IdeContextFactsOptions = {}): IdeContextFacts {
  const now = options.now ?? Date.now
  const refreshTtlMs = options.refreshTtlMs ?? IDE_CONTEXT_REFRESH_TTL_MS
  const failureTtlMs = options.failureTtlMs ?? IDE_CONTEXT_FAILURE_TTL_MS
  const maxEntries = Math.max(1, options.maxEntries ?? IDE_CONTEXT_MAX_ENTRIES)
  const cache = new Map<string, CacheEntry>()

  const trim = (): void => {
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next()
      if (oldest.done === true) break
      const entry = cache.get(oldest.value)
      if (entry?.inFlight !== undefined) {
        // 跳过进行中的条目，避免丢掉正在刷新的结果；临时保底，防止无限循环。
        let removed = false
        for (const key of cache.keys()) {
          if (key === oldest.value) continue
          const candidate = cache.get(key)
          if (candidate?.inFlight !== undefined) continue
          cache.delete(key)
          removed = true
          break
        }
        if (!removed) break
        continue
      }
      cache.delete(oldest.value)
    }
  }

  const ensureFresh = (agent: IdeAgentLike): Promise<void> => {
    const root = syncRootOf(reader, agent)
    if (root === undefined) return Promise.resolve()
    const sessionId = sessionIdOf(agent)
    const key = `${sessionId ?? ''}\u0000${root}`
    const current = cache.get(key)
    if (current?.inFlight !== undefined) return current.inFlight
    if (current !== undefined && now() < current.expiresAt) return Promise.resolve()

    const entry: CacheEntry = {
      ...(current?.value === undefined ? {} : { value: current.value }),
      expiresAt: Number.MAX_SAFE_INTEGER,
    }
    cache.set(key, entry)
    trim()
    const promise = (async () => {
      try {
        let resolvedRoot = root
        let resolvedSessionId = sessionId
        try {
          const resolved = await resolveSessionRoot(reader, agent)
          resolvedRoot = resolved.root
          resolvedSessionId = resolved.sessionId
        } catch {
          // keep sync root/session; the service may not provide ensure().
        }
        let build: IdeBuildSummary | undefined
        const buildAgent = reader.get('devtoolsBuildAgent') as BuildAgentLike | undefined
        if (typeof buildAgent?.modules === 'function') {
          try {
            const result = await buildAgent.modules({
              root: resolvedRoot,
              ...(resolvedSessionId === undefined ? {} : { sessionId: resolvedSessionId }),
            })
            if (isRecord(result) && result['ok'] === true && typeof result['providerId'] === 'string') {
              const units = Array.isArray(result['units']) ? result['units'] : []
              const shownUnits: string[] = []
              for (const unit of units.slice(0, 4)) {
                if (!isRecord(unit)) continue
                const name = typeof unit['name'] === 'string' && unit['name'] !== '' ? unit['name'] : unit['id']
                if (typeof name === 'string' && name !== '') shownUnits.push(name)
              }
              const total = typeof result['total'] === 'number' ? result['total'] : units.length
              build = {
                providerId: result['providerId'],
                unitCount: total,
                shownUnits,
                truncated: result['truncated'] === true,
              }
            }
          } catch {
            // omit build facts for this refresh
          }
        }
        let runConfigCount: number | undefined
        const runs = reader.get('runs') as RunsLike | undefined
        if (typeof runs?.launchList === 'function') {
          try {
            const file = await runs.launchList(
              workspaceFileScopeOf(resolvedSessionId ?? '', resolvedRoot),
            )
            if (Array.isArray(file?.configs)) runConfigCount = file.configs.length
          } catch {
            // omit run config count
          }
        }
        const value: IdeContextFactsValue = {
          ...(build === undefined ? {} : { build }),
          ...(runConfigCount === undefined ? {} : { runConfigCount }),
        }
        if (Object.keys(value).length > 0) entry.value = value
        entry.expiresAt = now() + refreshTtlMs
      } catch (error) {
        entry.expiresAt = now() + failureTtlMs
        void messageOf(error)
      } finally {
        entry.inFlight = undefined
      }
    })()
    entry.inFlight = promise
    return promise
  }

  return {
    text: (agent) => {
      const root = syncRootOf(reader, agent)
      if (root === undefined) return ''
      const key = `${sessionIdOf(agent) ?? ''}\u0000${root}`
      return formatIdeContext(reader, agent, cache.get(key)?.value)
    },
    ensureFresh,
  }
}

/**
 * 注册 IDE 工作区事实上下文与刷新监听器。
 * 仅在 `systemPrompt` 可用时调用（由 `ctx.inject(['systemPrompt'], ...)` 挂载）。
 * @param scope - 注入后的作用域。
 * @param options - 缓存/时钟选项。
 */
export function registerIdeContext(scope: Context, options: IdeContextFactsOptions = {}): IdeContextFacts {
  const facts = createIdeContextFacts(scope as unknown as IdeServiceReader, options)
  scope.systemPrompt.context({
    name: IDE_CONTEXT_NAME,
    order: IDE_CONTEXT_ORDER,
    interpolate: false,
    required: false,
    text: (context) => {
      const agent = (context as unknown as { agent?: IdeAgentLike }).agent
      return agent === undefined ? '' : facts.text(agent)
    },
  })
  scope.on('system-prompt/assemble', (_assembly, context, next) => {
    const agent = (context as unknown as { agent?: IdeAgentLike }).agent
    if (agent !== undefined) void facts.ensureFresh(agent)
    return next()
  })
  return facts
}
