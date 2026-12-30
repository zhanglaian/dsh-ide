/**
 * 工具层的公共部分：**从 Agent 会话里拿到工作区根**。
 *
 * ## 为什么工具不能复用 Remote 端点那套
 *
 * Remote 端点的第一个参数是 `workspaceFileScope`，那是**网关**按参数名
 * 解析出来的（`dsh-api-workspace-files` 注册的 lookup，把线上的 session id
 * 换成 `{sessionId, workspaceRoot}`）。工具调用**不经过网关**，没有这一步。
 *
 * 但两者要的是同一个东西。DSH 0.3 起，会话的有效工作目录可以被 Host 移动，
 * `session.header.cwd` 只是原始项目；所以先找 `workingDirectory.ensure(agent, signal)`
 * 校验并取当前有效目录（和平台工具同一条路子，而不是用 `process.cwd()`，设计规则 #17）。
 * 服务缺席或旧版没有 `ensure` 时，才回退到 `exec.agent.session.header.cwd`。
 *
 * 拿到根之后，工具**直接调服务的公开方法**并塞一个自己拼的 scope 进去。
 * 这样服务那套逻辑（校验、超时、串行化、脱敏）一行都不用改，
 * 也不会出现"面板能做、Agent 不能做"或者反过来的裂缝。
 */
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { workspaceFileScopeOf } from './workspace-scope.js'

/** 读取可选服务所需的最小上下文形状（不要求把它写进 cordis 的 inject）。 */
interface ServiceReader {
  get(name: string): unknown
}

/**
 * DSH 0.3 `workingDirectory` 服务里用到的那一小块。
 * 用结构化类型探测而不是 import 服务类型：shared 还要在 0.2.2 的类型上编译。
 */
interface WorkingDirectoryLike {
  ensure?: (
    agent: NonNullable<ToolRunContext['agent']>,
    signal?: AbortSignal,
  ) => Promise<string>
}

/**
 * 从一次工具调用里解出工作区。
 *
 * @param exec - 工具执行上下文。
 * @param ctx - 宿主上下文（只通过 `get` 读取可选的 workingDirectory 服务）。
 * @param signal - 取消信号；省略时用执行上下文自带的 signal。
 * @returns 网关那套端点在用的同一种 scope。
 * @throws 当调用方不是会话里的 Agent（比如有人直接 `ctx.tools.execute`）。
 */
export async function agentScope(
  exec: ToolRunContext,
  ctx?: ServiceReader | undefined,
  signal?: AbortSignal | undefined,
): Promise<WorkspaceFileScope> {
  const agent = exec.agent
  const session = agent?.session
  if (agent === undefined || session === undefined) {
    // 这条消息是给模型看的 —— 它得知道为什么调不通，而不是收到一句 "internal error"
    throw new Error('This tool must be called by an agent inside a session (the session working directory is unavailable)')
  }

  // `ctx.get` 不要求 inject；服务缺席/旧版没有 ensure 时回退 header.cwd。
  const workingDirectory = ctx?.get('workingDirectory') as WorkingDirectoryLike | undefined
  if (typeof workingDirectory?.ensure === 'function') {
    const workspaceRoot = await workingDirectory.ensure(agent, signal ?? exec.signal)
    if (typeof workspaceRoot === 'string' && workspaceRoot !== '') {
      return workspaceFileScopeOf(session.header.id, workspaceRoot)
    }
  }

  const workspaceRoot = session.header.cwd
  if (workspaceRoot === undefined) {
    throw new Error('This tool must be called by an agent inside a session (the session working directory is unavailable)')
  }
  return workspaceFileScopeOf(session.header.id, workspaceRoot)
}

/**
 * 工具返回值里统一用的"给人看的一句话"。
 *
 * `output.render` 是**必需**的（§8.2），而且返回的是 `ContentBlock[]`
 * 不是字符串 —— 设计稿 §8.3 里写的是 `render: (v) => '...'`，那个签名不对。
 * @param text - 内容。
 * @returns 一个 text block。
 */
export function textBlock(text: string): { type: 'text'; text: string }[] {
  return [{ type: 'text', text }]
}
