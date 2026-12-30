/**
 * Language Platform v2 —— Agent 构建工具（Batch 2 C）。
 *
 * 把 Host 侧的 `devtoolsBuildAgent` 服务注册成 5 个 DSH Agent 工具：
 * `ide_build_modules`、`ide_build_classpath`、`ide_build_compile`、`ide_build_status`、
 * `ide_build_cancel`。
 *
 * 设计约束：
 * - 工具只做参数校验、会话作用域解析、请求转发与有界结果整形；构建事实 / classpath /
 *   编译全部复用 `devtoolsBuildAgent`（进而复用 `devtoolsRoleGateway`），不 import 具体
 *   构建或语言包，也不写死构建工具；
 * - 根与会话一律来自当前 Agent 会话（`agentScope` / `workspaceRootOf`），模型不能传任意
 *   root；`path` 必须是工作区相对文件路径（拒绝绝对路径、`..` 与根外路径）；
 * - 只读工具（`ide_build_modules`、`ide_build_classpath`、`ide_build_status`）
 *   `isConcurrencySafe` 返回 true；`ide_build_compile` 与 `ide_build_cancel` 是执行 /
 *   变更类，不设置并行安全标记；
 * - 编译是异步的：`ide_build_compile` 立即返回 `buildId` 与 `status:'running'`，用
 *   `ide_build_status` 轮询、`ide_build_cancel` 取消。后台执行的是现有构建适配器的
 *   `buildCompile` Promise（不是新执行器 / 队列；等通用入队端口存在后可切换）；
 * - 输出有界：服务已裁剪 units / warnings / entries / 输出 / 诊断 / 命令，工具输出 schema
 *   只暴露稳定字段并带 `truncated` / `truncatedFields` 标记；
 * - 工具英文描述 / 渲染，描述里给出下一步指引；`execute` 包装所有异常为可读 failure，
 *   不把异常或堆栈抛给模型。
 */
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import { validateWorkspaceRelativePath } from './language-agent-api.js'
import { MAX_BUILD_MESSAGE_CHARS, type BuildAgentApi } from './build-agent-api.js'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

interface ToolRegistrar {
  register(tool: ToolDefinition): unknown
}

function isToolRegistrar(value: unknown): value is ToolRegistrar {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { register?: unknown }).register === 'function'
  )
}

/** 解析工具注册面：优先 `ctx.get('tools')`，兼容只有 `ctx.tools` 的 mock / 旧宿主。 */
function resolveTools(ctx: Context): ToolRegistrar | undefined {
  const reader = ctx as unknown as { get?: (name: string) => unknown; tools?: unknown }
  if (typeof reader.get === 'function') {
    let viaGet: unknown
    try {
      viaGet = reader.get('tools')
    } catch {
      viaGet = undefined
    }
    if (isToolRegistrar(viaGet)) return viaGet
  }
  let direct: unknown
  try {
    direct = reader.tools
  } catch {
    direct = undefined
  }
  return isToolRegistrar(direct) ? direct : undefined
}

/** `agentScope` 只通过 `get` 读取可选的 `workingDirectory` 服务；没有 `get` 的 mock 传 undefined。 */
function serviceReaderOf(ctx: Context): { get(name: string): unknown } | undefined {
  const candidate = ctx as unknown as { get?: unknown }
  return typeof candidate.get === 'function'
    ? (ctx as unknown as { get(name: string): unknown })
    : undefined
}

interface AgentContext {
  readonly root: string
  readonly sessionId?: string
}

/** 当前会话的工作区根与 sessionId（与其它 IDE 工具同一套 `agentScope` 解析）。 */
async function agentContextOf(exec: ToolRunContext, ctx: Context): Promise<AgentContext> {
  const scope = await agentScope(exec, serviceReaderOf(ctx))
  const root = workspaceRootOf(scope)
  const sessionId =
    typeof scope.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : undefined
  return sessionId === undefined ? { root } : { root, sessionId }
}

/** 工具内异常统一转成可读 failure（不返回堆栈）。 */
function toolFailure(code: string, error: unknown): { ok: false; failure: { code: string; message: string } } {
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, failure: { code, message: message.slice(0, MAX_BUILD_MESSAGE_CHARS) } }
}

type PathCheck =
  | { readonly ok: true; readonly path: string | undefined }
  | { readonly ok: false; readonly failure: { readonly code: string; readonly message: string } }

/** 可选的 `path` 参数：工作区相对文件路径，拒绝绝对路径、`..`、根自身与空串。 */
function optionalBuildPath(root: string, raw: unknown): PathCheck {
  if (raw === undefined) return { ok: true, path: undefined }
  const checked = validateWorkspaceRelativePath(root, raw)
  if (!checked.ok) return { ok: false, failure: { code: 'invalid-path', message: checked.message } }
  if (checked.path === '') {
    return {
      ok: false,
      failure: { code: 'invalid-path', message: 'path must point to a file inside the workspace root, not the root itself' },
    }
  }
  return { ok: true, path: checked.path }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

// ───────────────────────────── 渲染（英文，有界摘要） ─────────────────────────────

interface FailureValue {
  readonly code?: unknown
  readonly message?: unknown
}

function renderFailure(prefix: string, failure: FailureValue | undefined): string {
  const code = typeof failure?.code === 'string' && failure.code !== '' ? ` (${failure.code})` : ''
  const message = typeof failure?.message === 'string' && failure.message !== '' ? failure.message : 'unknown error'
  return `${prefix}: ${message}${code}`
}

function renderWarnings(warnings: readonly unknown[]): string[] {
  if (warnings.length === 0) return []
  const lines: string[] = [`Warnings (${warnings.length}):`]
  for (const raw of warnings) {
    const item = isRecord(raw) ? raw : {}
    const code = typeof item['code'] === 'string' ? item['code'] : 'warning'
    const message = typeof item['message'] === 'string' ? item['message'] : ''
    const unit = typeof item['unit'] === 'string' && item['unit'] !== '' ? ` [unit ${item['unit']}]` : ''
    lines.push(`  - ${code}: ${message}${unit}`)
  }
  return lines
}

interface ModulesRenderValue {
  readonly ok: boolean
  readonly providerId?: string
  readonly units?: readonly unknown[]
  readonly matchedUnitId?: string
  readonly warnings?: readonly unknown[]
  readonly truncated?: boolean
  readonly total?: number
  readonly failure?: FailureValue
}

function renderModules(value: ModulesRenderValue): string {
  if (!value.ok) return renderFailure('Build modules failed', value.failure)
  const units = Array.isArray(value.units) ? value.units : []
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  const total = isFiniteNumber(value.total) ? value.total : units.length
  const lines = [
    `Build provider: ${typeof value.providerId === 'string' ? value.providerId : 'unknown'}; ` +
      `units: ${units.length} of ${total}${value.truncated === true ? ' (truncated)' : ''}`,
  ]
  if (typeof value.matchedUnitId === 'string') lines.push(`Matched unit for path: ${value.matchedUnitId}`)
  if (units.length === 0) {
    lines.push('No build units reported.')
  } else {
    for (const raw of units) {
      const unit = isRecord(raw) ? raw : {}
      const id = typeof unit['id'] === 'string' ? unit['id'] : '?'
      const name = typeof unit['name'] === 'string' ? unit['name'] : ''
      const dir = typeof unit['dir'] === 'string' && unit['dir'] !== '' ? unit['dir'] : '.'
      const kind = typeof unit['kind'] === 'string' ? unit['kind'] : 'unit'
      const sourceRoots = Array.isArray(unit['sourceRoots']) ? unit['sourceRoots'].length : 0
      const outputDirs = Array.isArray(unit['outputDirs']) ? unit['outputDirs'].length : 0
      lines.push(`- ${id} (${kind}) name=${JSON.stringify(name)} dir=${dir} sourceRoots=${sourceRoots} outputDirs=${outputDirs}`)
    }
  }
  lines.push(...renderWarnings(warnings))
  lines.push('Use ide_build_classpath or ide_build_compile with a unit id (or a workspace-relative path) to target a unit.')
  return lines.join('\n')
}

interface ClasspathRenderValue {
  readonly ok: boolean
  readonly providerId?: string
  readonly unit?: unknown
  readonly entries?: readonly string[]
  readonly systemEntries?: readonly string[]
  readonly warnings?: readonly unknown[]
  readonly truncated?: boolean
  readonly total?: number
  readonly systemTotal?: number
  readonly failure?: FailureValue
}

function renderClasspath(value: ClasspathRenderValue): string {
  if (!value.ok) return renderFailure('Build classpath failed', value.failure)
  const unit = isRecord(value.unit) ? value.unit : {}
  const entries = Array.isArray(value.entries) ? value.entries : []
  const systemEntries = Array.isArray(value.systemEntries) ? value.systemEntries : []
  const total = isFiniteNumber(value.total) ? value.total : entries.length
  const lines = [
    `Classpath for unit ${String(unit['id'] ?? '?')} (name=${String(unit['name'] ?? '')}, dir=${String(unit['dir'] ?? '.')}) ` +
      `from ${typeof value.providerId === 'string' ? value.providerId : 'unknown'}: ${entries.length} of ${total} entries` +
      `${value.truncated === true ? ' (truncated)' : ''}`,
  ]
  for (const entry of entries) lines.push(`  ${entry}`)
  if (systemEntries.length > 0) {
    const systemTotal = isFiniteNumber(value.systemTotal) ? value.systemTotal : systemEntries.length
    lines.push(`System entries: ${systemEntries.length} of ${systemTotal}`)
    for (const entry of systemEntries) lines.push(`  ${entry}`)
  }
  lines.push(...renderWarnings(Array.isArray(value.warnings) ? value.warnings : []))
  return lines.join('\n')
}

interface CompileStartRenderValue {
  readonly ok: boolean
  readonly buildId?: string
  readonly providerId?: string
  readonly unit?: unknown
  readonly status?: string
  readonly failure?: FailureValue
}

function renderCompileStart(value: CompileStartRenderValue): string {
  if (!value.ok) return renderFailure('Build compile could not start', value.failure)
  const unit = isRecord(value.unit) ? value.unit : {}
  return [
    `Compile started: buildId=${String(value.buildId ?? '?')} (provider=${String(value.providerId ?? 'unknown')}, ` +
      `unit=${String(unit['id'] ?? '?')}, status=${String(value.status ?? 'running')}).`,
    'The build runs in the background. Poll ide_build_status with this buildId for status and bounded results; ' +
      'use ide_build_cancel to request cancellation.',
  ].join('\n')
}

interface CompileStatusRenderValue {
  readonly ok: boolean
  readonly buildId?: string
  readonly providerId?: string
  readonly unit?: unknown
  readonly status?: string
  readonly result?: unknown
  readonly failure?: FailureValue
}

function renderCompileStatus(value: CompileStatusRenderValue): string {
  if (!value.ok) return renderFailure('Build status failed', value.failure)
  const unit = isRecord(value.unit) ? value.unit : {}
  const lines = [
    `Build ${String(value.buildId ?? '?')}: status=${String(value.status ?? 'unknown')} ` +
      `(provider=${String(value.providerId ?? 'unknown')}, unit=${String(unit['id'] ?? '?')}, dir=${String(unit['dir'] ?? '.')})`,
  ]
  const result = isRecord(value.result) ? value.result : undefined
  if (result === undefined) {
    if (value.status === 'running') lines.push('The build is still running; poll ide_build_status again.')
    return lines.join('\n')
  }
  const bits: string[] = [`ok=${result['ok'] === true ? 'true' : 'false'}`]
  if (isFiniteNumber(result['ms'])) bits.push(`ms=${String(result['ms'])}`)
  if (result['truncated'] === true) bits.push('truncated')
  lines.push(`Result: ${bits.join(', ')}`)
  const command = isRecord(result['command']) ? result['command'] : undefined
  if (command !== undefined) {
    const label = typeof command['label'] === 'string' ? command['label'] : 'command'
    const argv = Array.isArray(command['argv']) ? command['argv'].map((arg) => String(arg)).join(' ') : ''
    const exitCode = isFiniteNumber(command['exitCode']) ? ` exitCode=${String(command['exitCode'])}` : ''
    lines.push(`Command: ${label}${argv === '' ? '' : ` [${argv}]`}${exitCode}`)
  }
  if (typeof result['reason'] === 'string' && result['reason'] !== '') lines.push(`Reason: ${result['reason']}`)
  const diagnostics = Array.isArray(result['diagnostics']) ? result['diagnostics'] : []
  if (diagnostics.length > 0) {
    lines.push(`Diagnostics (${diagnostics.length}, positions are 0-based line:character):`)
    for (const raw of diagnostics) {
      const item = isRecord(raw) ? raw : {}
      const range = isRecord(item['range']) ? item['range'] : {}
      const start = isRecord(range['start']) ? range['start'] : {}
      const line = isFiniteNumber(start['line']) ? start['line'] : 0
      const character = isFiniteNumber(start['character']) ? start['character'] : 0
      const severity = typeof item['severity'] === 'string' ? item['severity'] : 'error'
      const message = typeof item['message'] === 'string' ? item['message'].replace(/\s+/gu, ' ').trim() : ''
      const source = typeof item['source'] === 'string' && item['source'] !== '' ? item['source'] : undefined
      const code =
        typeof item['code'] === 'string' || typeof item['code'] === 'number' ? String(item['code']) : undefined
      const suffixParts = [source, code].filter((part): part is string => part !== undefined)
      const suffix = suffixParts.length > 0 ? ` [${suffixParts.join(':')}]` : ''
      const uri = typeof item['uri'] === 'string' ? item['uri'] : '?'
      lines.push(`  ${uri}:${String(line)}:${String(character)} ${severity}: ${message}${suffix}`)
    }
  }
  if (typeof result['initialLog'] === 'string' && result['initialLog'] !== '') {
    lines.push(`Initial log:\n${result['initialLog']}`)
  }
  if (typeof result['output'] === 'string' && result['output'] !== '') {
    lines.push(`Output:\n${result['output']}`)
  }
  if (Array.isArray(result['truncatedFields']) && result['truncatedFields'].length > 0) {
    lines.push(`Truncated fields: ${result['truncatedFields'].map((field) => String(field)).join(', ')}`)
  }
  return lines.join('\n')
}

interface CancelRenderValue {
  readonly ok: boolean
  readonly buildId?: string
  readonly cancelled?: boolean
  readonly failure?: FailureValue
}

function renderCancel(value: CancelRenderValue): string {
  if (!value.ok) return renderFailure('Build cancel failed', value.failure)
  const buildId = typeof value.buildId === 'string' && value.buildId !== '' ? value.buildId : '?'
  if (value.cancelled === true) {
    return (
      `Cancellation requested for build ${buildId}. If the build adapter ignores cancellation, ` +
      'ide_build_status reports the actual final status instead of pretending it was cancelled.'
    )
  }
  return `Build ${buildId} was not running (already finished or cancelled); nothing was cancelled. Use ide_build_status to read the final result.`
}

// ───────────────────────────── 工具注册 ─────────────────────────────

/**
 * 注册全部 5 个构建 Agent 工具。
 *
 * @param ctx - 插件上下文（`ctx.inject(['tools'], scope => registerBuildTools(scope, api))` 的 scope）。
 * @param api - `devtoolsBuildAgent` 服务实现。
 *
 * 拿不到 `tools` 服务时安静降级（不注册、不抛错），不影响构建服务本身。注册返回的
 * disposer 交给 `ctx.effect` 随插件卸载回收（mock ctx 没有 `effect` 时忽略）。
 */
export function registerBuildTools(ctx: Context, api: BuildAgentApi): void {
  const tools = resolveTools(ctx)
  if (tools === undefined) return
  const disposers: Array<() => void> = []
  const register = (tool: ToolDefinition): void => {
    const dispose = tools.register(tool)
    if (typeof dispose === 'function') disposers.push(dispose as () => void)
  }

  register(
    defineTool({
      name: 'ide_build_modules',
      description:
        'Inspect the build system for the current session workspace: detects the build provider and returns build units ' +
        '(projects/modules) with id, name, directory, kind, source roots, output dirs and warnings. Optionally pass a ' +
        'workspace-relative file path (path) to mark which unit owns the file via matchedUnitId (all units are still ' +
        'listed). Use this first, then pass a unit id (or path) to ide_build_classpath or ide_build_compile. Output is ' +
        'bounded (truncated/total). Read-only: does not build or edit files.',
      parameters: {
        path: {
          type: 'string',
          description:
            'Optional workspace-relative file path (no absolute paths or "..") used to mark the owning build unit.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            providerId: { type: 'string' },
            units: { type: 'array', items: { type: 'json' } },
            matchedUnitId: { type: 'string' },
            warnings: { type: 'array', items: { type: 'json' } },
            truncated: { type: 'boolean' },
            total: { type: 'integer' },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
        render: (_args, value) => textBlock(renderModules(value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        try {
          const agent = await agentContextOf(exec, ctx)
          const checked = optionalBuildPath(agent.root, args.path)
          if (!checked.ok) return { ok: false, failure: checked.failure }
          const result = await api.modules({
            root: agent.root,
            ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
            ...(checked.path === undefined ? {} : { path: checked.path }),
          })
          if (!result.ok) {
            return { ok: false, failure: { code: result.failure.code, message: result.failure.message } }
          }
          return {
            ok: true,
            providerId: result.providerId,
            units: result.units as unknown as Json[],
            ...(result.matchedUnitId === undefined ? {} : { matchedUnitId: result.matchedUnitId }),
            warnings: result.warnings as unknown as Json[],
            truncated: result.truncated,
            total: result.total,
          }
        } catch (error) {
          return toolFailure('internal-error', error)
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_build_classpath',
      description:
        'Return the build classpath for one build unit of the current session workspace. Select the unit with unit (its ' +
        'id, or a unique dir/name from ide_build_modules) or path (a workspace-relative file resolved through the build ' +
        'provider); when both are given, path takes precedence. A workspace with exactly one unit is selected ' +
        'automatically; with several units pass unit or path. Returns unit, bounded entries/systemEntries ' +
        '(truncated/total), warnings and readable failures. Read-only: does not build or edit files.',
      parameters: {
        unit: {
          type: 'string',
          description: 'Build unit id (or a unique dir/name) from ide_build_modules. Ignored when path is given.',
        },
        path: {
          type: 'string',
          description:
            'Workspace-relative file path (no absolute paths or "..") used to locate the owning build unit; takes precedence over unit.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            providerId: { type: 'string' },
            unit: { type: 'json' },
            entries: { type: 'array', items: { type: 'string' } },
            systemEntries: { type: 'array', items: { type: 'string' } },
            warnings: { type: 'array', items: { type: 'json' } },
            truncated: { type: 'boolean' },
            total: { type: 'integer' },
            systemTotal: { type: 'integer' },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
        render: (_args, value) => textBlock(renderClasspath(value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        try {
          const agent = await agentContextOf(exec, ctx)
          const checked = optionalBuildPath(agent.root, args.path)
          if (!checked.ok) return { ok: false, failure: checked.failure }
          const result = await api.classpath({
            root: agent.root,
            ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
            ...(checked.path === undefined && args.unit !== undefined ? { unit: args.unit } : {}),
            ...(checked.path === undefined ? {} : { path: checked.path }),
          })
          if (!result.ok) {
            return { ok: false, failure: { code: result.failure.code, message: result.failure.message } }
          }
          return {
            ok: true,
            providerId: result.providerId,
            unit: result.unit as unknown as Json,
            entries: [...result.entries],
            ...(result.systemEntries === undefined ? {} : { systemEntries: [...result.systemEntries] }),
            warnings: result.warnings as unknown as Json[],
            truncated: result.truncated,
            total: result.total,
            ...(result.systemTotal === undefined ? {} : { systemTotal: result.systemTotal }),
          }
        } catch (error) {
          return toolFailure('internal-error', error)
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_build_compile',
      description:
        'Start an asynchronous compile of one build unit in the current session workspace and return immediately with a ' +
        'buildId and status "running". Select the unit with unit (id or unique dir/name) or path (workspace-relative ' +
        'file); path takes precedence when both are given, and a single-unit workspace is selected automatically. Poll ' +
        'ide_build_status with the buildId to read the bounded result (ok/failed, duration, output tail, diagnostics, ' +
        'command) and use ide_build_cancel to request cancellation. This triggers build work and follows the host ' +
        'approval policy.',
      parameters: {
        unit: {
          type: 'string',
          description: 'Build unit id (or a unique dir/name) from ide_build_modules. Ignored when path is given.',
        },
        path: {
          type: 'string',
          description:
            'Workspace-relative file path (no absolute paths or "..") used to locate the owning build unit; takes precedence over unit.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            buildId: { type: 'string' },
            providerId: { type: 'string' },
            unit: { type: 'json' },
            status: { type: 'string', enum: ['running'] },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
        render: (_args, value) => textBlock(renderCompileStart(value)),
      },
      async execute(args, exec) {
        try {
          const agent = await agentContextOf(exec, ctx)
          const checked = optionalBuildPath(agent.root, args.path)
          if (!checked.ok) return { ok: false, failure: checked.failure }
          const result = await api.compile({
            root: agent.root,
            ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
            ...(checked.path === undefined && args.unit !== undefined ? { unit: args.unit } : {}),
            ...(checked.path === undefined ? {} : { path: checked.path }),
          })
          if (!result.ok) {
            return { ok: false, failure: { code: result.failure.code, message: result.failure.message } }
          }
          return {
            ok: true,
            buildId: result.buildId,
            providerId: result.providerId,
            unit: result.unit as unknown as Json,
            status: result.status,
          }
        } catch (error) {
          return toolFailure('internal-error', error)
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_build_status',
      description:
        'Read the status and bounded result of a compile started by ide_build_compile in the current session workspace. ' +
        'status is running, done, failed or cancelled; once finished, result carries ok, ms, bounded output/initialLog ' +
        'tails, reason, diagnostics and command, with a truncated flag and truncatedFields. Unknown or cross-session / ' +
        'cross-root buildIds are rejected with a readable failure. Read-only: poll again while running.',
      parameters: {
        buildId: {
          type: 'string',
          required: true,
          description: 'buildId returned by ide_build_compile.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            buildId: { type: 'string' },
            providerId: { type: 'string' },
            unit: { type: 'json' },
            status: { type: 'string', enum: ['running', 'done', 'failed', 'cancelled'] },
            result: { type: 'json' },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
        render: (_args, value) => textBlock(renderCompileStatus(value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        try {
          const agent = await agentContextOf(exec, ctx)
          if (agent.sessionId === undefined) {
            return {
              ok: false,
              failure: { code: 'invalid-request', message: 'a session id is required to query a build handle' },
            }
          }
          const buildId = typeof args.buildId === 'string' ? args.buildId.trim() : ''
          if (buildId === '') {
            return { ok: false, failure: { code: 'invalid-request', message: 'buildId must be a non-empty string' } }
          }
          const result = api.compileStatus({ sessionId: agent.sessionId, root: agent.root, buildId })
          if (!result.ok) {
            return { ok: false, failure: { code: result.failure.code, message: result.failure.message } }
          }
          return {
            ok: true,
            buildId: result.buildId,
            providerId: result.providerId,
            unit: result.unit as unknown as Json,
            status: result.status,
            ...(result.result === undefined ? {} : { result: result.result as unknown as Json }),
          }
        } catch (error) {
          return toolFailure('internal-error', error)
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_build_cancel',
      description:
        'Request cancellation of a running compile started by ide_build_compile in the current session workspace. ' +
        'Returns cancelled=true when a running job was signalled, and false when it had already finished. If the build ' +
        'adapter ignores cancellation, ide_build_status reports the real final status (done or failed) instead of ' +
        'pretending it was cancelled. This changes build state and follows the host approval policy.',
      parameters: {
        buildId: {
          type: 'string',
          required: true,
          description: 'buildId returned by ide_build_compile.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            buildId: { type: 'string' },
            cancelled: { type: 'boolean' },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
        render: (_args, value) => textBlock(renderCancel(value)),
      },
      async execute(args, exec) {
        try {
          const agent = await agentContextOf(exec, ctx)
          const buildId = typeof args.buildId === 'string' ? args.buildId.trim() : ''
          if (agent.sessionId === undefined) {
            return {
              ok: false,
              ...(buildId === '' ? {} : { buildId }),
              failure: { code: 'invalid-request', message: 'a session id is required to cancel a build handle' },
            }
          }
          if (buildId === '') {
            return { ok: false, failure: { code: 'invalid-request', message: 'buildId must be a non-empty string' } }
          }
          const result = api.compileCancel({ sessionId: agent.sessionId, root: agent.root, buildId })
          if (!result.ok) {
            return {
              ok: false,
              buildId,
              failure: { code: result.failure.code, message: result.failure.message },
            }
          }
          return { ok: true, buildId, cancelled: result.cancelled }
        } catch (error) {
          return toolFailure('internal-error', error)
        }
      },
    }),
  )

  if (disposers.length > 0) {
    const effect = (ctx as unknown as { effect?: (fn: () => () => void, label?: string) => unknown }).effect
    if (typeof effect === 'function') {
      try {
        effect.call(
          ctx,
          () => () => {
            for (const dispose of disposers.splice(0)) {
              try {
                dispose()
              } catch {
                // 卸载清理不应影响其它插件。
              }
            }
          },
          'dsh-ide-languages: build agent tools',
        )
      } catch {
        // 特殊 mock 宿主没有正常 effect 语义时忽略；工具仍已注册。
      }
    }
  }
}
