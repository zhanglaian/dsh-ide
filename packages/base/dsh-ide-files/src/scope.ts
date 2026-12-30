/**
 * 裸 HTTP 路由用的"session id → 工作区作用域"解析。
 *
 * ## 为什么要抄这一份
 *
 * Remote 调用走网关，网关替我们把 session id 换成 `WorkspaceFileScope`
 * （`dsh-api-workspace-files` 注册的 `workspaceFileScope` lookup）。
 * 但 `GET /devtools-files/file` 这种**裸 HTTP** 请求不经过网关 ——
 * 它是浏览器为了 `<img src>` / `<iframe src>` 直接发的，没有任何
 * 参数装配的机会。
 *
 * DSH 0.3 把"会话的有效工作区根"收在 `workspaceFiles.scopeOf(sessionId)` 里：
 * 活跃会话走 `sandboxPolicy.resolve({ session }).workspaceRoot`（跟随
 * workingDirectory projection / Host 移动），历史会话优先读 workingDirectory
 * 缓存再退回 `header.cwd`。平台已经有同一个 lookup 的宿主侧入口，这里优先复用
 * 它，免得两套解析在"会话中途换了目录"时再次分叉。
 *
 * 0.2.2 没有 `scopeOf`，才继续逐字复刻旧 lookup 的解析逻辑
 * （`dsh-api-workspace-files/lib/index.js` 里
 * `scope.typert.lookups.register('workspaceFileScope', ...)` 的 `resolve`）：
 *
 * 1. 活跃会话的 header 优先
 * 2. 没有活跃会话时查 `sessionPersistence`（关掉再打开的历史会话）
 * 3. `workspaceRoot` = `header.cwd ?? sandboxPolicy.workspaceRoot`
 *
 * ⚠️ 复刻而不是"接受客户端传来的 root"：如果 root 由查询串决定，那么任何能
 * 发同源请求的东西都能把 root 指到 `/`，围栏就白做了。session id 是
 * **不可伪造的**（它得先在宿主里存在），root 由宿主自己推导。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { workspaceFileScopeOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
// 纯类型导入：拉进 `ctx.sessions` / `ctx.sandboxPolicy` 的模块增强。
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

/** 历史会话的最小形状（`sessionPersistence.stat` 的返回）。 */
interface StoredSessionHeader {
  readonly header?: { readonly cwd?: string } | undefined
}

/** DSH 0.3 `workspaceFiles` 上新增的宿主侧解析入口（0.2.2 的类型里没有它）。 */
interface WorkspaceFilesScopeLookup {
  scopeOf?: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<WorkspaceFileScope | undefined>
}

/**
 * 解析一个 session id 对应的工作区作用域。
 *
 * @param ctx - 宿主上下文。
 * @param sessionId - 会话 id（来自查询串）。
 * @param signal - 取消信号（仅 0.3 的 `scopeOf` 会用它取消历史会话的持久化读取）。
 * @returns 作用域；会话不存在时为 `undefined`。
 */
export async function resolveScope(
  ctx: Context,
  sessionId: string,
  signal?: AbortSignal,
): Promise<WorkspaceFileScope | undefined> {
  // 不用 `ctx.workspaceFiles` 属性访问：插件的 inject 列表里没有它，cordis 会报
  // "cannot get property ... without inject"；`ctx.get` 不要求 inject。
  const workspaceFiles = ctx.get('workspaceFiles') as unknown as WorkspaceFilesScopeLookup | undefined
  if (workspaceFiles !== undefined && typeof workspaceFiles.scopeOf === 'function') {
    return signal === undefined
      ? workspaceFiles.scopeOf(sessionId)
      : workspaceFiles.scopeOf(sessionId, signal)
  }

  const live = ctx.sessions.get(sessionId as never)?.header as { cwd?: string } | undefined
  let header: { cwd?: string } | undefined = live
  if (header === undefined) {
    const persistence = ctx.get('sessionPersistence') as
      | { stat: (id: string) => Promise<StoredSessionHeader | undefined> }
      | undefined
    if (persistence !== undefined) {
      const stored = await persistence.stat(sessionId)
      header = stored?.header
    }
  }
  if (header === undefined) return undefined
  return workspaceFileScopeOf(sessionId, header.cwd ?? ctx.sandboxPolicy.workspaceRoot)
}
