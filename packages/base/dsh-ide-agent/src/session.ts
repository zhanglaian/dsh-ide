/**
 * 会话工作区根解析。
 *
 * 与语言 Agent 工具保持同一口径：先让 `workingDirectory.ensure(agent, signal)`
 * 校验并取当前有效目录（Host 移动过工作目录时 `session.header.cwd` 只是原始项目），
 * 服务缺席或旧版没有 `ensure` 时才回退到 `session.header.cwd`。
 * 绝不使用 `process.cwd()`。
 */
import type { IdeAgentLike, IdeServiceReader } from './types.js'

/** 解析出的会话作用域。 */
export interface IdeSessionScope {
  /** 当前会话有效工作区根（绝对路径）。 */
  readonly root: string
  /** 会话 id（来自 `agent.session.header.id`）。 */
  readonly sessionId?: string | undefined
}

/** DSH `workingDirectory` 服务里用到的最小形状（结构化探测，不 import 服务类型）。 */
interface WorkingDirectoryLike {
  ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> | string
}

/**
 * 读会话 id（缺失时返回 undefined）。
 * @param agent - 收到命令的 Agent。
 * @returns 会话 id 或 undefined。
 */
export function sessionIdOf(agent: IdeAgentLike): string | undefined {
  const id = agent.session?.header?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 解析当前会话的工作区根与会话 id。
 *
 * @param ctx - 宿主上下文（只通过 `get()` 读可选的 `workingDirectory` 服务）。
 * @param agent - 收到命令的 Agent。
 * @param signal - 取消信号，传给 `workingDirectory.ensure`。
 * @returns 工作区根与可选会话 id。
 * @throws 当 `ensure` 抛错、或服务缺席且 `session.header.cwd` 为空时。
 */
export async function resolveSessionRoot(
  ctx: IdeServiceReader,
  agent: IdeAgentLike,
  signal?: AbortSignal,
): Promise<IdeSessionScope> {
  const sessionId = sessionIdOf(agent)
  const workingDirectory = ctx.get('workingDirectory') as WorkingDirectoryLike | undefined
  if (typeof workingDirectory?.ensure === 'function') {
    const root = await workingDirectory.ensure(agent, signal)
    if (typeof root === 'string' && root !== '') return { root, sessionId }
  }
  const fallback = agent.session?.header?.cwd
  if (typeof fallback === 'string' && fallback !== '') return { root: fallback, sessionId }
  throw new Error(
    'the session has no working directory (workingDirectory.ensure returned no directory and session.header.cwd is empty)',
  )
}
