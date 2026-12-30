/**
 * `WorkspaceFileScope` 的跨版本读取与构造。
 *
 * DSH 0.4.0-alpha.2 起 `WorkspaceFileScope.workspaceRoot` 被移除，改为
 * `roots: readonly { host, rootDir }[]`（见 DSH 升级指南
 * `explicit-hostid-workspace-files`）。本仓库仍声明 `engines.dsh: "*"`，
 * 所以宿主侧所有"从作用域拿工作区根"的地方都走 {@link workspaceRootOf}，
 * 同时兼容新旧两种形状；需要自己构造作用域的地方（工具层、裸 HTTP 回退）
 * 走 {@link workspaceFileScopeOf}。
 *
 * 纯函数 + 类型导入，不引入任何运行时依赖，客户端与宿主都能安全 import。
 */
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'

/** DSH 0.4 的根绑定形状（与平台 `WorkspaceRootBinding` 同形）。 */
export interface WorkspaceScopeRootBinding {
  readonly host:
    | { readonly kind: 'local' }
    | { readonly kind: 'exec-host'; readonly id: string }
  readonly rootDir: string
}

/**
 * 运行时可能拿到的两种作用域形状。
 *
 * - 新版（>= 0.4.0-alpha.2）：`roots` 是权威字段；
 * - 旧版（<= 0.4.0-alpha.1）：只有 `workspaceRoot`。
 */
export interface WorkspaceScopeLike {
  readonly sessionId?: WorkspaceFileScope['sessionId'] | string
  readonly roots?: readonly WorkspaceScopeRootBinding[]
  readonly workspaceRoot?: string
}

/**
 * 取作用域里的本地工作区根。
 *
 * 新版优先取 `host.kind === 'local'` 的绑定，没有时退回第一个有 `rootDir`
 * 的绑定（插件全部功能都跑在本机工作区上）；新版没有可用绑定或拿到的是
 * 旧版形状时，退回 `workspaceRoot`。
 *
 * @param scope - 网关换出的 `WorkspaceFileScope`（新旧形状皆可）。
 * @returns 工作区根的绝对路径。
 * @throws 作用域里既没有可用的 `roots` 也没有 `workspaceRoot`。
 */
export function workspaceRootOf(scope: WorkspaceScopeLike): string {
  const roots = scope.roots
  if (Array.isArray(roots) && roots.length > 0) {
    let first: string | undefined
    for (const binding of roots) {
      const rootDir = binding.rootDir
      if (typeof rootDir !== 'string' || rootDir === '') continue
      if (binding.host?.kind === 'local') return rootDir
      first ??= rootDir
    }
    if (first !== undefined) return first
  }
  if (typeof scope.workspaceRoot === 'string' && scope.workspaceRoot !== '') {
    return scope.workspaceRoot
  }
  throw new Error('WorkspaceFileScope 里没有可用的工作区根（既无 roots 也无 workspaceRoot）')
}

/**
 * 构造同时兼容新旧 DSH 的会话作用域。
 *
 * 新字段 `roots` 给 DSH >= 0.4.0-alpha.2 用，附带的 `workspaceRoot` 给旧版
 * 宿主（仍按 `scope.workspaceRoot` 读）用。多余的字段对平台无副作用：
 * `WorkspaceFileScope` 只经过进程内传递，不序列化给浏览器。
 *
 * @param sessionId - 会话 id。
 * @param rootDir - 本地工作区根绝对路径。
 * @returns 既满足新版 `WorkspaceFileScope` 又带旧字段的作用域。
 */
export function workspaceFileScopeOf(
  sessionId: string,
  rootDir: string,
): WorkspaceFileScope & { readonly workspaceRoot: string } {
  return {
    sessionId: sessionId as WorkspaceFileScope['sessionId'],
    roots: [{ host: { kind: 'local' }, rootDir }],
    workspaceRoot: rootDir,
  }
}
