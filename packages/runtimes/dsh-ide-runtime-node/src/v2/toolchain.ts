/**
 * Node v2 toolchain provider（W5）：包装包内 `createNodeToolchain`。
 *
 * 映射取舍：
 * - 解析语义完全复用本地规格（显式两层：项目配置 > 全局设置；不读环境变量 / PATH）；
 * - v2 `ToolchainResolveRequest.project` 视为“按 kind 的项目工具链选择”（兼容
 *   `{ toolchain: { node: ... } }` 与 `{ node: '...' }`）；`global` 视为本 kind 的全局
 *   设置切片（兼容 `{ node: { path } }`、`{ settings: { path } }` 与扁平的
 *   `{ path }` / `{ node: '/path' }`）；
 * - `ToolchainResolved.env` 用 v1 `envOf(resolved, {}, platform)` 给出**增量**环境
 *   （Node 只注入 PATH 前置），消费方需要与基础 env 合并；v1 的 `wrapper` 标记在 v2
 *   `ToolchainResolved` 里没有对应字段，不迁移（Node 工具链没有 wrapper）；
 * - `inspect` 由 `resolve + spec.probeVersion` 组合（v1 spec 只有 `probeVersion`，没有
 *   `inspect`）；版本探测会跑 `node --version`（经注入的窄子进程面），失败只省略版本；
 * - v1 spec 没有 `install`，manifest 不声明 install，provider 不提供该方法。
 */
import type {
  ToolchainInspection,
  ToolchainProvider,
  ToolchainResolveRequest,
  ToolchainResolved,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { createNodeToolchain, type NodeToolchainDeps, type NodeToolchainResolveContext } from '../toolchain.js'
import { nodeProviderDescriptor } from './manifest.js'

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function stringRecordOf(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

/**
 * v2 的 project 段 → v1 `projectToolchain`（扁平 `kind → 路径`）。
 *
 * @param project - `ToolchainResolveRequest.project`。
 * @returns v1 项目工具链选择。
 */
export function projectToolchainOf(
  project: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> {
  if (project === undefined) return {}
  const nested = project['toolchain']
  if (isRecord(nested)) return stringRecordOf(nested)
  const node = project['node']
  if (isRecord(node)) {
    const path = stringOf(node['path'])
    if (path !== undefined) return { node: path }
  }
  return stringRecordOf(project)
}

/**
 * v2 的 global 段 → v1 `settings`（`path` / `packageManager` 等本 kind 设置）。
 *
 * @param global - `ToolchainResolveRequest.global`。
 * @returns v1 全局工具链设置切片。
 */
export function settingsOf(
  global: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> {
  if (global === undefined) return {}
  const node = global['node']
  if (isRecord(node)) {
    const nested = stringRecordOf(node)
    if (Object.keys(nested).length > 0) return nested
  }
  const settings = global['settings']
  if (isRecord(settings)) {
    const nested = stringRecordOf(settings)
    if (Object.keys(nested).length > 0) return nested
  }
  const flat = stringRecordOf(global)
  if (flat['path'] !== undefined) return flat
  const nodePath = flat['node']
  if (nodePath !== undefined) return { ...flat, path: nodePath }
  return flat
}

/**
 * v2 `ToolchainResolveRequest` → v1 `ToolchainResolveContext`。
 *
 * v1 上下文刻意没有 `env`（显式两层解析不读环境变量）；v2 请求里的 `env` 不参与。
 */
export function resolveContextOf(request: ToolchainResolveRequest): NodeToolchainResolveContext {
  return {
    root: request.root,
    platform: request.platform,
    projectToolchain: projectToolchainOf(request.project),
    settings: settingsOf(request.global),
  }
}

/**
 * 造 Node 的 v2 toolchain provider。
 *
 * @param deps - 与 v1 工具链规格相同的 fs / 版本探测依赖。
 * @returns v2 `ToolchainProvider`（`node#toolchain`）。
 */
export function createNodeToolchainProvider(deps: NodeToolchainDeps): ToolchainProvider {
  const spec = createNodeToolchain(deps)
  const descriptor = nodeProviderDescriptor('toolchain')
  if (descriptor.role !== 'toolchain') throw new Error('node manifest provider "toolchain" is not role "toolchain"')
  const resolve = async (request: ToolchainResolveRequest): Promise<ToolchainResolved | undefined> => {
    const resolved = await spec.resolve(resolveContextOf(request))
    if (resolved === undefined) return undefined
    const env = spec.envOf(resolved, {}, request.platform)
    return {
      kind: spec.kind,
      path: resolved.path,
      ...(resolved.version === undefined ? {} : { version: resolved.version }),
      ...(resolved.source === undefined ? {} : { source: resolved.source }),
      ...(Object.keys(env).length === 0 ? {} : { env }),
    }
  }
  return {
    ...descriptor,
    role: 'toolchain',
    resolve,
    inspect: async (request: ToolchainResolveRequest): Promise<ToolchainInspection> => {
      const resolved = await resolve(request)
      if (resolved === undefined) {
        return {
          available: false,
          reason: `no ${spec.kind} runtime is configured for this workspace (project toolchain or global settings)`,
        }
      }
      const version = await spec.probeVersion(resolved.path)
      return {
        available: true,
        path: resolved.path,
        ...(version === undefined ? {} : { version }),
      }
    },
  }
}
