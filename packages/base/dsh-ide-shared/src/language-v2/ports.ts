/**
 * Language Platform v2 —— 宿主端口与权限门控（ADR-0035）。
 *
 * provider 只能通过宿主注入的端口访问项目文件、执行、网络或外部只读资源；
 * 不能自行 spawn、安装产物或维护全局状态。v2.0 先保证 API 中介的能力边界，
 * 进程级/Worker 隔离作为独立安全课题继续推进。
 */
import type { ProviderId } from './ids.js'
import type { Permission } from './manifest.js'
import { PERMISSION_PORTS } from './manifest.js'

/** 一次执行请求（由执行底座审批、记录、取消和回收）。 */
export interface ExecutionRequest {
  readonly providerId: ProviderId
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly purpose?: string
}

/** 一次执行的结果。 */
export interface ExecutionResult {
  readonly exitCode: number | null
  readonly signal?: string
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly timedOut?: boolean
  readonly cancelled?: boolean
  readonly truncated?: boolean
}

/** 一个受管进程句柄（start 返回）。 */
export interface ExecutionHandle {
  readonly pid?: number
  readonly result: Promise<ExecutionResult>
  cancel(): void
  write?(data: string): Promise<void>
  close?(): Promise<void>
  onStdout?(listener: (chunk: string) => void): () => void
  onStderr?(listener: (chunk: string) => void): () => void
}

/** 执行端口（dsh-ide-runs 实现）。 */
export interface ExecutionPort {
  exec(request: ExecutionRequest): Promise<ExecutionResult>
  start(request: ExecutionRequest): Promise<ExecutionHandle>
}

/** 工作区目录项。 */
export interface WorkspaceEntry {
  readonly uri: string
  readonly name: string
  readonly kind: 'file' | 'directory' | 'symlink' | (string & {})
}

/** 工作区搜索请求。 */
export interface WorkspaceSearchQuery {
  readonly query: string
  readonly glob?: string
  readonly limit?: number
  readonly signal?: AbortSignal
}

/** 工作区搜索命中。 */
export interface WorkspaceSearchMatch {
  readonly uri: string
  readonly line: number
  readonly character: number
  readonly preview?: string
}

/**
 * 工作区只读端口（project.read）。
 *
 * 方法都可带一个可选的 `root`（绝对路径的现有目录；实现负责 realpath 规范化与
 * 根内包含校验）：
 * - 省略 `root` = 端口构造时的默认根（保持既有单根调用兼容）；
 * - 给出 `root` 时 URI 仍是该根下的工作区相对路径；不同根的读写互不混淆；
 * - 非法 / 不存在 / 含 `..` 的 root，以及 `..` / 绝对路径 / 符号链接逃逸的 URI，
 *   按「不存在 / 空」处理（不抛给 provider 外）。
 *
 * 具体允许哪些 root 由调用方（宿主 HTTP 端点 / 内核）按白名单校验；端口自身只
 * 保证每次调用都落在本次请求的 root 内。
 */
export interface WorkspaceReadPort {
  list(uri: string, root?: string): Promise<readonly WorkspaceEntry[]>
  readFile(uri: string, root?: string): Promise<string | undefined>
  exists(uri: string, root?: string): Promise<boolean>
  search(query: WorkspaceSearchQuery, root?: string): Promise<readonly WorkspaceSearchMatch[]>
}

/** 外部只读端口（external.read；受可信根/许可清单约束）。 */
export interface ExternalReadPort {
  readFile(path: string): Promise<string | undefined>
  list(path: string): Promise<readonly string[]>
}

/** 网络请求。 */
export interface NetworkRequest {
  readonly url: string
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** 网络响应。 */
export interface NetworkResponse {
  readonly status: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body: string
}

/** 网络端口（network）。 */
export interface NetworkPort {
  fetch(request: NetworkRequest): Promise<NetworkResponse>
}

/** 宿主注入给 provider 的全部端口。 */
export interface ProviderPorts {
  readonly execution?: ExecutionPort
  readonly workspace?: WorkspaceReadPort
  readonly external?: ExternalReadPort
  readonly network?: NetworkPort
}

/** 端口键 → 所需权限。 */
export const PORT_PERMISSIONS: Readonly<Record<keyof ProviderPorts, Permission>> = Object.freeze({
  execution: 'process.exec',
  workspace: 'project.read',
  external: 'external.read',
  network: 'network',
})

/** 权限 → 端口键（与 manifest 的 PERMISSION_PORTS 同源）。 */
export function portsForPermission(permission: Permission): readonly (keyof ProviderPorts)[] {
  switch (permission) {
    case 'project.read':
      return ['workspace']
    case 'process.exec':
      return ['execution']
    case 'external.read':
      return ['external']
    case 'network':
      return ['network']
  }
}

/**
 * 按 manifest 权限裁剪宿主端口：未声明的权限对应端口不会交给 provider。
 *
 * 返回新对象；不会修改传入的 ports。
 */
export function portsForPermissions(permissions: readonly Permission[], ports: ProviderPorts): ProviderPorts {
  const granted = new Set<keyof ProviderPorts>()
  for (const permission of permissions) {
    for (const key of portsForPermission(permission)) granted.add(key)
  }
  const out: { -readonly [K in keyof ProviderPorts]?: ProviderPorts[K] } = {}
  if (granted.has('execution') && ports.execution !== undefined) out.execution = ports.execution
  if (granted.has('workspace') && ports.workspace !== undefined) out.workspace = ports.workspace
  if (granted.has('external') && ports.external !== undefined) out.external = ports.external
  if (granted.has('network') && ports.network !== undefined) out.network = ports.network
  return out
}

/** 判断权限集合是否允许访问某端口。 */
export function canUsePort(permissions: readonly Permission[], port: keyof ProviderPorts): boolean {
  return permissions.includes(PORT_PERMISSIONS[port])
}

/** 权限矩阵（与 manifest 的 PERMISSION_PORTS 一致；供守卫/文档消费）。 */
export const PERMISSION_PORT_MATRIX: Readonly<Record<Permission, readonly string[]>> = PERMISSION_PORTS
