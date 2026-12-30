/**
 * 测试 / 调试 Agent 工具的共用小工具（不包含任何领域逻辑）。
 *
 * 这里只放三件事：
 * - 从插件 scope 解析 `tools` 注册面（缺失时安静降级）；
 * - 把 Cordis 的 `effect` 清理挂到 scope 上（mock 宿主没有 effect 时忽略）；
 * - 工作区相对路径校验与有界的文本 / 数字裁剪辅助。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { workspaceRelativeOf } from '@zhangzhian/dsh-ide-shared/path-link'

/** 工具注册面的最小形状（真实 `ToolsService` 与测试替身都满足）。 */
export interface ToolRegistrar {
  register(tool: ToolDefinition): unknown
}

/** 可选服务读取面（`ctx.get`）。 */
export interface ServiceReader {
  get(name: string): unknown
}

/** 记录某次输出是否发生了裁剪。 */
export interface TruncationState {
  truncated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 判断值是否像工具注册面。 */
function isToolRegistrar(value: unknown): value is ToolRegistrar {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { register?: unknown }).register === 'function'
  )
}

/**
 * 解析工具注册面：优先 `ctx.tools`，兼容只在 `ctx.get('tools')` 暴露的宿主。
 *
 * 拿不到时返回 undefined —— 调用方安静降级（不注册、不抛错），服务本体不受影响。
 * @param ctx - 插件 / 注入 scope。
 * @returns 工具注册面或 undefined。
 */
export function resolveTools(ctx: Context): ToolRegistrar | undefined {
  const candidate = ctx as unknown as {
    tools?: unknown
    get?: (name: string) => unknown
  }
  try {
    if (isToolRegistrar(candidate.tools)) return candidate.tools
  } catch {
    // 某些代理 ctx 读属性会抛；继续尝试 get。
  }
  if (typeof candidate.get !== 'function') return undefined
  try {
    const viaGet = candidate.get('tools')
    if (isToolRegistrar(viaGet)) return viaGet
  } catch {
    // 可选服务缺席 / 读取失败都按降级处理。
  }
  return undefined
}

/**
 * `agentScope` 只通过 `get` 读取可选 `workingDirectory`；没有 `get` 的 mock 不能直接传 ctx。
 * @param ctx - 插件 / 注入 scope。
 * @returns 可读取服务的最小面，或 undefined。
 */
export function serviceReaderOf(ctx: Context): ServiceReader | undefined {
  const candidate = ctx as unknown as { get?: unknown }
  return typeof candidate.get === 'function' ? (ctx as unknown as ServiceReader) : undefined
}

/**
 * 把清理函数挂到 Cordis scope 的 `effect` 上（作用域销毁时调用）。
 *
 * mock 宿主没有 `effect` 或 effect 语义不完整时忽略，不影响工具注册。
 * @param ctx - 插件 / 注入 scope。
 * @param cleanup - 幂等清理函数。
 * @param label - 诊断标签。
 */
export function attachCleanup(ctx: Context, cleanup: () => void, label: string): void {
  const effect = (ctx as unknown as { effect?: (fn: () => () => void, label?: string) => unknown }).effect
  if (typeof effect !== 'function') return
  try {
    effect.call(ctx, () => cleanup, label)
  } catch {
    // 特殊 mock / 已销毁 scope：工具仍已注册，由调用方兜底。
  }
}

/** 把未知抛出物变成可读的单行消息（不泄漏堆栈）。 */
export function messageOf(cause: unknown): string {
  if (cause instanceof Error) {
    const message = cause.message.trim()
    return message === '' ? cause.name : message
  }
  if (typeof cause === 'string' && cause.trim() !== '') return cause.trim()
  if (isRecord(cause)) {
    const nested = cause['failure']
    if (isRecord(nested) && typeof nested['message'] === 'string' && nested['message'].trim() !== '') {
      return nested['message'].trim()
    }
    const message = cause['message']
    if (typeof message === 'string' && message.trim() !== '') return message.trim()
  }
  return 'Unknown error'
}

/** 解析纯对象（裁剪 / 归一化用）。 */
export function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

/** 有限整数（用于行号 / frameIndex），非法值返回 fallback。 */
export function integerOf(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
}

/**
 * 有界文本：超过上限时截断并带省略号，同时标记 `truncated`。
 * @param value - 原始值（非字符串返回 undefined）。
 * @param max - 最大保留字符数。
 * @param state - 裁剪状态（可选）。
 * @returns 裁剪后的字符串或 undefined。
 */
export function clipText(value: unknown, max: number, state?: TruncationState): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.length <= max) return value
  if (state !== undefined) state.truncated = true
  return `${value.slice(0, max)}…`
}

/**
 * 把多行摘要按字符预算截断；超出时追加一句说明，避免整段倾倒给模型。
 * @param lines - 逐行文本。
 * @param maxChars - 预算（字符）。
 * @param note - 超出预算时追加的说明。
 * @returns 拼接后的文本。
 */
export function joinCapped(lines: readonly string[], maxChars: number, note: string): string {
  let out = ''
  let omitted = false
  for (const line of lines) {
    const next = out === '' ? line : `${out}\n${line}`
    if (next.length > maxChars) {
      omitted = true
      break
    }
    out = next
  }
  if (omitted) out = out === '' ? note : `${out}\n${note}`
  return out
}

export type WorkspacePathCheck =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly message: string }

/**
 * 校验并规范化 Agent 传入的工作区相对路径。
 *
 * 规则：拒绝绝对路径（POSIX / Windows 盘符 / UNC）、NUL、任何 `..` 段、空路径，
 * 以及词法归一后落在工作区根之外或恰好等于根自身的路径。
 * @param root - 当前会话的工作区根（绝对路径）。
 * @param raw - 模型给的原始路径。
 * @returns 规范化后的工作区相对路径或可读错误。
 */
export function validateWorkspaceRelativePath(root: string, raw: unknown): WorkspacePathCheck {
  if (typeof raw !== 'string') return { ok: false, message: 'path must be a string' }
  const text = raw.trim()
  if (text === '') return { ok: false, message: 'path must be a non-empty workspace-relative path' }
  if (text.includes('\u0000')) return { ok: false, message: 'path must not contain NUL bytes' }
  const slashed = text.replaceAll('\\', '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:/u.test(slashed)) {
    return {
      ok: false,
      message: `path "${text}" must be relative to the workspace root; absolute paths are not accepted`,
    }
  }
  if (slashed.split('/').includes('..')) {
    return { ok: false, message: `path "${text}" must stay inside the workspace root (no ".." segments)` }
  }
  const relative = workspaceRelativeOf(root, text)
  if (relative === undefined) {
    return { ok: false, message: `path "${text}" is outside the workspace root` }
  }
  if (relative === '') {
    return {
      ok: false,
      message: `path "${text}" must point to a file or directory inside the workspace root`,
    }
  }
  return { ok: true, path: relative }
}
