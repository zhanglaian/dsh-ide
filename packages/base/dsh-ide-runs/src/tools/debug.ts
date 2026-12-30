/**
 * 调试只读 Agent 工具（Batch 2 D2）：`ide_debug_state`。
 *
 * ## 只读快照，不包含控制面
 *
 * 复用 `RunsService.debugState(scope)`（与编辑器调试器视图同一份快照）：phase、
 * 断点、线程、栈帧、变量、当前帧下标、暂停位置、提示、静音与最近调试输出。
 * 没有调试会话时 `RunsService.debugState` 本身返回 `detached` 快照；本工具把它
 * 投影成 `{ ok: true, phase: 'detached', ... }`，不当作错误。
 *
 * 所有数组与字符串都裁剪并汇总到 `truncated` 布尔值，避免把完整调试状态倾倒给模型。
 *
 * ## D3（调试控制）本批不开放
 *
 * attach/start、断点增删/条件编辑、continue/pause/step、evaluate 属于 R2 高风险动作：
 * `evaluate` 等价任意代码执行，attach/断点变更会改变目标进程行为。DSH 0.4 的
 * `defineTool` 没有工具级审批字段，审批只能靠 `tools/pre-execute` / 宿主策略，插件
 * 不得自建第二套权限 UI。在真实 DSH 会话里验证宿主审批语义（`ask`/`deny` 行为、
 * `danger-full-access` + `approval: never` 等组合是否 fail-closed）之前，本包**不注册
 * 任何调试控制工具**（连半成品也不留）；后续只有在审批门槛通过、按 R2 分级验证
 * 至少两类真实调试后端后才开放。这里只记录结论，不实现控制动作。
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'
import type { DebugPhase, DebugState } from '../contract.js'
import {
  attachCleanup,
  clipText,
  integerOf,
  joinCapped,
  messageOf,
  recordOf,
  resolveTools,
  serviceReaderOf,
  type TruncationState,
} from './agent-util.js'

/** 断点最多返回条数。 */
export const MAX_DEBUG_BREAKPOINTS = 100

/** 线程最多返回条数。 */
export const MAX_DEBUG_THREADS = 50

/** 栈帧最多返回条数。 */
export const MAX_DEBUG_FRAMES = 50

/** 局部变量最多返回条数。 */
export const MAX_DEBUG_VARIABLES = 100

/** 调试输出最多返回条数（宿主本身只保留最近若干条，这里再收紧）。 */
export const MAX_DEBUG_OUTPUT = 20

/** 调试字符串字段（变量值 / 条件 / 输出等）最大字符数。 */
export const MAX_DEBUG_TEXT_CHARS = 1000

/** 暂停提示 / 消息最大字符数。 */
export const MAX_DEBUG_MESSAGE_CHARS = 1000

/** 路径 / id / 类名等标识字段最大字符数。 */
export const MAX_DEBUG_ID_CHARS = 500

/** 调试摘要 render 的字符预算。 */
export const MAX_DEBUG_RENDER_CHARS = 6000

const DEBUG_PHASES: readonly DebugPhase[] = ['detached', 'attaching', 'running', 'paused', 'exited']

/** 工具消费的最小调试状态面（结构上由 `RunsService` 满足）。 */
export interface DebugToolsService {
  debugState(scope: WorkspaceFileScope): Promise<DebugState>
}

export interface DebugToolValue {
  ok: boolean
  phase: DebugPhase
  breakpoints: JsonValue[]
  threads: JsonValue[]
  frames: JsonValue[]
  variables: JsonValue[]
  frameIndex: number
  muted: boolean
  output: JsonValue[]
  truncated: boolean
  pause?: { reason: string; path?: string; line?: number }
  message?: string
  failure?: { code: string; message: string }
}

const failureSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string', required: true },
    message: { type: 'string', required: true },
  },
} as const

function phaseOf(value: unknown): DebugPhase {
  return typeof value === 'string' && (DEBUG_PHASES as readonly string[]).includes(value)
    ? (value as DebugPhase)
    : 'detached'
}

function boundedArray(value: unknown, max: number, state: TruncationState): readonly unknown[] {
  if (!Array.isArray(value)) return []
  if (value.length > max) state.truncated = true
  return value.slice(0, max)
}

function failureValue(code: string, message: string): DebugToolValue {
  return {
    ok: false,
    phase: 'detached',
    breakpoints: [],
    threads: [],
    frames: [],
    variables: [],
    frameIndex: 0,
    muted: false,
    output: [],
    truncated: false,
    failure: { code, message },
  }
}

/**
 * 把 `DebugState` 投影成有界快照（所有数组 / 字符串裁剪并汇总 `truncated`）。
 * 未知 / 缺失状态按 detached 空快照处理，不抛错。
 * @param state - 服务返回的调试快照（可缺失 / 畸形）。
 * @returns 有界工具输出。
 */
export function boundDebugState(state: unknown): DebugToolValue {
  const raw = recordOf(state)
  const stateTrunc: TruncationState = { truncated: false }
  const phase = phaseOf(raw?.['phase'])

  const breakpoints: JsonValue[] = []
  for (const entry of boundedArray(raw?.['breakpoints'], MAX_DEBUG_BREAKPOINTS, stateTrunc)) {
    const source = recordOf(entry)
    if (source === undefined) continue
    const path = clipText(source['path'], MAX_DEBUG_ID_CHARS, stateTrunc)
    if (path === undefined) continue
    const item: Record<string, JsonValue> = { path, line: integerOf(source['line'], 0) }
    const condition = clipText(source['condition'], MAX_DEBUG_TEXT_CHARS, stateTrunc)
    if (condition !== undefined) item['condition'] = condition
    const hitCondition = clipText(source['hitCondition'], MAX_DEBUG_TEXT_CHARS, stateTrunc)
    if (hitCondition !== undefined) item['hitCondition'] = hitCondition
    const logMessage = clipText(source['logMessage'], MAX_DEBUG_TEXT_CHARS, stateTrunc)
    if (logMessage !== undefined) item['logMessage'] = logMessage
    const target = clipText(source['target'], MAX_DEBUG_ID_CHARS, stateTrunc)
    if (target !== undefined) item['target'] = target
    if (typeof source['applied'] === 'boolean') item['applied'] = source['applied']
    const error = clipText(source['error'], MAX_DEBUG_TEXT_CHARS, stateTrunc)
    if (error !== undefined) item['error'] = error
    breakpoints.push(item)
  }

  const threads: JsonValue[] = []
  for (const entry of boundedArray(raw?.['threads'], MAX_DEBUG_THREADS, stateTrunc)) {
    const source = recordOf(entry)
    if (source === undefined) continue
    const id = clipText(source['id'], MAX_DEBUG_ID_CHARS, stateTrunc) ?? ''
    const name = clipText(source['name'], MAX_DEBUG_ID_CHARS, stateTrunc) ?? id
    threads.push({ id, name, current: source['current'] === true })
  }

  const frames: JsonValue[] = []
  for (const [position, entry] of boundedArray(raw?.['frames'], MAX_DEBUG_FRAMES, stateTrunc).entries()) {
    const source = recordOf(entry)
    if (source === undefined) continue
    const frame: Record<string, JsonValue> = {
      index: Math.max(0, integerOf(source['index'], position)),
      className: clipText(source['className'], MAX_DEBUG_ID_CHARS, stateTrunc) ?? '',
      method: clipText(source['method'], MAX_DEBUG_ID_CHARS, stateTrunc) ?? '',
      line: integerOf(source['line'], 0),
    }
    const path = clipText(source['path'], MAX_DEBUG_ID_CHARS, stateTrunc)
    if (path !== undefined) frame['path'] = path
    frames.push(frame)
  }

  const variables: JsonValue[] = []
  for (const entry of boundedArray(raw?.['variables'], MAX_DEBUG_VARIABLES, stateTrunc)) {
    const source = recordOf(entry)
    if (source === undefined) continue
    variables.push({
      name: clipText(source['name'], MAX_DEBUG_ID_CHARS, stateTrunc) ?? '',
      type: clipText(source['type'], MAX_DEBUG_ID_CHARS, stateTrunc) ?? '',
      value: clipText(source['value'], MAX_DEBUG_TEXT_CHARS, stateTrunc) ?? '',
    })
  }

  const output: JsonValue[] = []
  for (const entry of boundedArray(raw?.['output'], MAX_DEBUG_OUTPUT, stateTrunc)) {
    const source = recordOf(entry)
    if (source === undefined) continue
    output.push({
      text: clipText(source['text'], MAX_DEBUG_TEXT_CHARS, stateTrunc) ?? '',
      category: source['category'] === 'error' ? 'error' : 'log',
    })
  }

  let pause: DebugToolValue['pause']
  const rawPause = recordOf(raw?.['pause'])
  if (rawPause !== undefined) {
    const reason = clipText(rawPause['reason'], 50, stateTrunc)
    if (reason !== undefined) {
      const value: { reason: string; path?: string; line?: number } = { reason }
      const path = clipText(rawPause['path'], MAX_DEBUG_ID_CHARS, stateTrunc)
      if (path !== undefined) value.path = path
      if (typeof rawPause['line'] === 'number' && Number.isFinite(rawPause['line'])) {
        value.line = Math.trunc(rawPause['line'])
      }
      pause = value
    }
  }

  const message = clipText(raw?.['message'], MAX_DEBUG_MESSAGE_CHARS, stateTrunc)
  const muted = raw?.['muted'] === true
  const frameIndex = Math.max(0, integerOf(raw?.['frameIndex'], 0))
  return {
    ok: true,
    phase,
    breakpoints,
    threads,
    frames,
    variables,
    frameIndex,
    muted,
    output,
    truncated: stateTrunc.truncated,
    ...(pause === undefined ? {} : { pause }),
    ...(message === undefined ? {} : { message }),
  }
}

// ───────────────────────────── render ─────────────────────────────

interface RenderBreakpoint {
  path: string
  line: number
  condition?: string
  hitCondition?: string
  logMessage?: string
  applied?: boolean
  error?: string
}

interface RenderThread {
  id: string
  name: string
  current: boolean
}

interface RenderFrame {
  index: number
  className: string
  method: string
  line: number
  path?: string
}

interface RenderVariable {
  name: string
  type: string
  value: string
}

interface RenderOutput {
  text: string
  category: string
}

function renderDebug(value: DebugToolValue): string {
  if (!value.ok) {
    return `Could not read debug state: ${value.failure?.message ?? 'unknown error'}`
  }
  const lines: string[] = []
  lines.push(
    `Debug state: ${value.phase}. Frame index: ${String(value.frameIndex)}. Muted: ${value.muted ? 'yes' : 'no'}.`,
  )
  if (value.message !== undefined) lines.push(`Message: ${value.message}`)
  if (value.pause !== undefined) {
    const where =
      value.pause.path !== undefined
        ? `${value.pause.path}${value.pause.line === undefined ? '' : `:${String(value.pause.line)}`}`
        : value.pause.line === undefined
          ? 'unknown location'
          : `line ${String(value.pause.line)}`
    lines.push(`Pause: ${where} (${value.pause.reason}).`)
  }
  if (value.truncated) {
    lines.push('(Snapshot was truncated; arrays and long text are bounded.)')
  }

  const breakpoints = value.breakpoints as unknown as RenderBreakpoint[]
  lines.push(`Breakpoints (${String(breakpoints.length)}):`)
  for (const breakpoint of breakpoints) {
    const extras: string[] = []
    if (breakpoint.applied === true) extras.push('applied')
    else if (breakpoint.applied === false) extras.push('not applied')
    if (breakpoint.condition !== undefined) extras.push(`condition=${breakpoint.condition}`)
    if (breakpoint.hitCondition !== undefined) extras.push(`hit=${breakpoint.hitCondition}`)
    if (breakpoint.logMessage !== undefined) extras.push(`log=${breakpoint.logMessage}`)
    if (breakpoint.error !== undefined) extras.push(`error=${breakpoint.error}`)
    lines.push(
      `- ${breakpoint.path}:${String(breakpoint.line)}${extras.length === 0 ? '' : ` [${extras.join(', ')}]`}`,
    )
  }

  const threads = value.threads as unknown as RenderThread[]
  lines.push(`Threads (${String(threads.length)}):`)
  for (const thread of threads) {
    lines.push(`- ${thread.current ? '* ' : ''}${thread.name} [id: ${thread.id}]`)
  }

  const frames = value.frames as unknown as RenderFrame[]
  lines.push(`Frames (${String(frames.length)}):`)
  for (const frame of frames) {
    const location =
      frame.path !== undefined ? `${frame.path}:${String(frame.line)}` : `line ${String(frame.line)}`
    lines.push(
      `- #${String(frame.index)} ${frame.className}.${frame.method} (${location})${frame.index === value.frameIndex ? ' [current]' : ''}`,
    )
  }

  const variables = value.variables as unknown as RenderVariable[]
  lines.push(`Variables (${String(variables.length)}):`)
  for (const variable of variables) {
    lines.push(`- ${variable.name}: ${variable.type} = ${variable.value}`)
  }

  const output = value.output as unknown as RenderOutput[]
  if (output.length > 0) {
    lines.push(`Output (${String(output.length)}):`)
    for (const entry of output) {
      lines.push(`- [${entry.category}] ${entry.text.replaceAll('\n', '\n  ')}`)
    }
  }
  return joinCapped(
    lines,
    MAX_DEBUG_RENDER_CHARS,
    '… (debug summary shortened; the snapshot arrays are bounded)',
  )
}

// ───────────────────────────── 注册 ─────────────────────────────

export interface DebugToolsHandle {
  dispose(): void
}

/**
 * 注册 `ide_debug_state` 只读工具。
 *
 * @param ctx - 注入 scope（`ctx.inject(['runs', 'tools'], scope => ...)`）。
 * @param service - `RunsService`（或结构相同的替身；缺 debugState 时返回 detached 快照）。
 * @returns `{ dispose }`；可重复调用。
 */
export function registerDebugTools(ctx: Context, service: DebugToolsService): DebugToolsHandle {
  const tools = resolveTools(ctx)
  if (tools === undefined) return { dispose: () => {} }
  const disposers: Array<() => void> = []
  let disposed = false

  const register = (tool: ToolDefinition): void => {
    const dispose = tools.register(tool)
    if (typeof dispose === 'function') disposers.push(dispose as () => void)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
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
      name: 'ide_debug_state',
      description:
        'Read the current debugger snapshot for this workspace (read-only): phase, breakpoints, threads, stack frames, ' +
        'local variables, current frame index, pause location, message, muted flag, and recent debug output. When no debug ' +
        'session exists it returns a detached snapshot with ok true. Arrays and text are bounded; truncated marks clipped ' +
        'or omitted content. This tool never attaches, steps, evaluates expressions, or edits breakpoints — debug control ' +
        'actions are not exposed until host approval semantics are verified.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            phase: {
              type: 'string',
              required: true,
              enum: ['detached', 'attaching', 'running', 'paused', 'exited'],
            },
            breakpoints: { type: 'array', required: true, items: { type: 'json' } },
            threads: { type: 'array', required: true, items: { type: 'json' } },
            frames: { type: 'array', required: true, items: { type: 'json' } },
            variables: { type: 'array', required: true, items: { type: 'json' } },
            frameIndex: { type: 'integer', required: true },
            pause: {
              type: 'object',
              additionalProperties: false,
              properties: {
                reason: { type: 'string', required: true },
                path: { type: 'string' },
                line: { type: 'integer' },
              },
            },
            message: { type: 'string' },
            muted: { type: 'boolean', required: true },
            output: { type: 'array', required: true, items: { type: 'json' } },
            truncated: { type: 'boolean', required: true },
            failure: failureSchema,
          },
        },
        render: (_args, value) => textBlock(renderDebug(value)),
      },
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        let scope: WorkspaceFileScope
        try {
          scope = await agentScope(exec, serviceReaderOf(ctx))
        } catch (cause) {
          return failureValue('session-unavailable', messageOf(cause))
        }
        const debugState = (service as DebugToolsService | undefined)?.debugState
        if (typeof debugState !== 'function') return boundDebugState(undefined)
        try {
          const state = await debugState.call(service, scope)
          return boundDebugState(state)
        } catch (cause) {
          return failureValue('debug-state-unavailable', messageOf(cause))
        }
      },
    }),
  )

  attachCleanup(ctx, dispose, 'dsh-ide-runs: debug agent tools')
  return { dispose }
}
