/**
 * **工具链窄端口的核心实现**：把「这个工作区现在该用哪套工具链」投影成构建工具
 * 插件消费的 `ToolchainPort`（只有 `resolve`）。
 *
 * ## 为什么放在 `launch/` 而不是 `build/` 或 `toolchain/`
 *
 * `runs/src/build/**`、`runs/src/toolchain/**` 有**中立性守卫**（ADR-0018 第 7 条：
 * 新模块不得出现 jdk 等具体工具词）。这个桥接层天然要按种类名分流，所以它属于
 * **旧落点** `launch/`（与 `launch/toolchain.ts` 同一个目录），不污染新模块的守卫。
 *
 * ## 票 14：Maven 走注册规格，JDK 仍走核心解析
 *
 * - JDK / Node：核心自己的登记表（`workspaceToolchain`），由显式三层播种；
 * - 其它种类：v2 `toolchain` provider 经 RoleGateway 适配成的 `ToolchainSpec`
 *   的 `resolve`。**没有注册规格时** `resolve(kind)` 返回 undefined —— 构建工具
 *   插件退回自己的兜底，与搬走前「没有 Maven 工具链」完全一致。
 *
 * ## 为什么没有候选
 *
 * `toolchain-explicit` 票 05/06 删掉了候选枚举：解析只剩显式三层，消费者只要
 * "该用哪个"，不需要"本机有哪些"。契约与实现都不再保留这条链。
 */
import type { ToolchainPort, ToolchainSpec } from '@zhangzhian/dsh-ide-shared/toolchain'
import type { ProjectConfigFs } from './project-config.js'
import type { GlobalToolchainPaths, ResolvedToolchain } from './toolchain.js'
import { javaExecutableOf } from './toolchain.js'
import { resolveWorkspaceToolchain, type ResolvedWorkspaceToolchain } from './workspace.js'

/**
 * 造端口需要的**最小事实集**。
 *
 * 全部由调用方（宿主 / 单测）注入：端口自己只碰纯逻辑与注入的 fs，不读
 * `process.env` / `process.platform`、不 new 服务。
 */
export interface ToolchainPortDeps<T = unknown> {
  /** 文件系统（`ctx.fs`；读项目配置用）。 */
  readonly fs: ProjectConfigFs<T>
  /** 工作区根（绝对路径）。 */
  readonly root: string
  /** 平台（`process.platform`），路径归一化用。 */
  readonly platform: string
  /** 全局设置里的工具链路径（JDK / Node）。 */
  readonly global: GlobalToolchainPaths
  /**
   * 用户级全局设置原表（ADR-0021；`<kind>.<field>`）。
   *
   * 端口按 kind 去掉前缀后交给规格的 `settings`，规格自己解释字段。
   */
  readonly globalSettings?: Readonly<Record<string, string>>
  /** v2 toolchain provider 适配成的规格（缺省 = 只有核心种类）。 */
  readonly specs?: readonly ToolchainSpec[]
  /** 项目配置里的工具链选择（交给规格的 `resolve`）。 */
  readonly projectToolchain?: Readonly<Record<string, string>>
  /** 探测工作区之外的绝对路径是否存在（项目配置诊断）。 */
  readonly pathExists?: (absolutePath: string) => Promise<boolean>
}

/**
 * 把工作区解析结果投影成窄端口的 `resolve(kind)` 返回值（核心拥有的种类）。
 *
 * 返回**可执行文件**（java / node 可执行路径）而不是安装目录：构建工具插件拿它
 * 就是要起进程的。插件拥有的种类（Maven）由规格自己的 `resolve` 负责。
 * @param resolved - 工作区默认解析结果。
 * @param kind - 工具链种类。
 * @param platform - 平台。
 * @returns `{ path, version? }`；核心不认识 / 解析不到时 undefined。
 */
export function toolchainResolvedPathOf(
  resolved: ResolvedToolchain,
  kind: string,
  platform: string,
): { readonly path: string; readonly version?: string } | undefined {
  if (kind === 'jdk') {
    const path = javaExecutableOf(resolved, platform)
    if (path === undefined) return undefined
    return { path, ...(resolved.jdk?.version === undefined ? {} : { version: resolved.jdk.version }) }
  }
  if (kind === 'node') {
    const entry = resolved.node
    if (entry === undefined || entry.path.trim() === '') return undefined
    return { path: entry.path, ...(entry.version === undefined ? {} : { version: entry.version }) }
  }
  // 未知 / 插件拥有的种类：没有核心兜底，交给注册规格（没有规格就是 undefined）。
  return undefined
}

/**
 * 造一个工作区的工具链端口。
 *
 * 解析结果在端口实例内**只算一次**（懒加载 + 缓存 Promise）：同一个构建工具
 * 解析动作里可能问多次，重复读项目配置没有意义；端口实例的生命周期就是
 * 「一次动作」，所以缓存不会让"改了配置不生效"。
 * @param deps - 见 {@link ToolchainPortDeps}。
 * @returns 可直接放进 `BuildToolContext.toolchain` 的窄端口。
 */
export function createToolchainPort<T>(deps: ToolchainPortDeps<T>): ToolchainPort {
  let resolvedWorkspace: Promise<ResolvedWorkspaceToolchain> | undefined
  const workspaceOf = (): Promise<ResolvedWorkspaceToolchain> => {
    resolvedWorkspace ??= resolveWorkspaceToolchain({
      fs: deps.fs,
      root: deps.root,
      global: deps.global,
      platform: deps.platform,
      ...(deps.pathExists === undefined ? {} : { pathExists: deps.pathExists }),
    })
    return resolvedWorkspace
  }

  const specOf = (kind: string): ToolchainSpec | undefined => deps.specs?.find((spec) => spec.kind === kind)

  /**
   * 全局设置里属于本 kind 的切片（去掉 `<kind>.` 前缀）。
   * @param kind - 工具链种类。
   * @returns 字段 → 值。
   */
  const settingsOf = (kind: string): Readonly<Record<string, string>> => {
    const all = deps.globalSettings
    if (all === undefined) return {}
    const prefix = `${kind}.`
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith(prefix)) out[key.slice(prefix.length)] = value
    }
    return out
  }

  const contextOf = (kind: string): {
    readonly root: string
    readonly platform: string
    readonly projectToolchain: Readonly<Record<string, string>>
    readonly settings: Readonly<Record<string, string>>
  } => ({
    root: deps.root,
    platform: deps.platform,
    projectToolchain: deps.projectToolchain ?? {},
    settings: settingsOf(kind),
  })

  /**
   * 规格解析结果补版本：规格自己的 `probeVersion` 是唯一知道怎么读版本的人。
   *
   * 核心 / 规格的 `resolve` 可以只给路径；需要版本时在端口这里补一次。
   * 探测失败只丢版本，不影响路径（"路径有效、版本未知"是合法状态）。
   */
  const withVersion = async (
    spec: ToolchainSpec | undefined,
    resolved: { readonly path: string; readonly version?: string } | undefined,
  ): Promise<{ readonly path: string; readonly version?: string } | undefined> => {
    if (resolved === undefined || resolved.version !== undefined) return resolved
    if (spec === undefined) return resolved
    try {
      const version = await spec.probeVersion(resolved.path)
      return version === undefined ? resolved : { ...resolved, version }
    } catch {
      return resolved
    }
  }

  return {
    async resolve(kind: string) {
      const spec = specOf(kind)
      if (kind === 'jdk' || kind === 'node') {
        const { workspace } = await workspaceOf()
        const core = toolchainResolvedPathOf(workspace.resolved, kind, deps.platform)
        if (core !== undefined) return withVersion(spec, core)
        /*
         * ★ Node 的全局/项目解析在语言插件自己的规格里（ADR-0021）：
         *   核心种子只有 JDK，不能把 `node` 永远当"解析不到"。规格存在时兜底，
         *   没有规格才返回 undefined（合法降级）。
         */
        if (spec === undefined) return undefined
        return withVersion(spec, await spec.resolve(contextOf(kind)))
      }
      // 没装提供该工具链的插件：合法降级 —— 插件退回自己的兜底（PATH 解析）。
      if (spec === undefined) return undefined
      return withVersion(spec, await spec.resolve(contextOf(kind)))
    },
  }
}
