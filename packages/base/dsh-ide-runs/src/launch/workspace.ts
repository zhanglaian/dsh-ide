/**
 * 「一个工作区的工具链」这一个动作的**唯一入口**（票 03 / D10）。
 *
 * ## 为什么还要多这一层
 *
 * 读项目配置（`project-config.ts`，要 fs）和按优先级解析（`toolchain.ts`，
 * 纯内存）是两块，但所有消费方要的都是"给我这个工作区现在该用的那套"。
 * 让每个调用点自己拼 `readProjectConfig` + `workspaceToolchain` 迟早会有人
 * 拼错顺序（或者忘了带 `pathExists`，于是不存在的 JDK 进了 spawn）。
 *
 * ## 为什么叫 resolve 而不是 cache
 *
 * **故意没有缓存**：配置是用户手改的，缓存就得管失效（mtime / fs.watch /
 * version token），而失效做错的症状是"改了配置不生效"。这里一次动作读一次
 * 小文件（+ 最多几个 stat 探测路径），成本可以忽略，换"改完下一次动作立刻生效"。
 * 要缓存的话，正确的位置是调用点（例如 dev 计划缓存已经带了工具链指纹）。
 *
 * ## 纯函数边界
 *
 * fs 是注入的（`ProjectConfigFs`），所以这个入口可以拿内存假 fs 单测；
 * 宿主只负责把 `ctx.fs` 和 `probeFs().exists` 递进来。
 */
import type { GlobalToolchainPaths, ToolchainEntry, WorkspaceToolchain } from './toolchain.js'
import { workspaceToolchain } from './toolchain.js'
import type { ProjectConfigFs, ProjectConfigRead } from './project-config.js'
import { readProjectConfig } from './project-config.js'

/** 解析一个工作区工具链的输入。 */
export interface ResolveWorkspaceToolchainInput<T = unknown> {
  /** 文件系统（`ctx.fs`）。 */
  readonly fs: ProjectConfigFs<T>
  /** 工作区根（绝对路径）。 */
  readonly root: string
  /** 全局设置里的工具链路径。 */
  readonly global: GlobalToolchainPaths
  /** 平台（`process.platform`）。 */
  readonly platform: string
  /** 探测工作区之外的绝对路径（工具链路径存在性诊断用）。 */
  readonly pathExists?: (absolutePath: string) => Promise<boolean>
  /** 插件注册规格解析出的工具链条目（顺序即优先级）。 */
  readonly extraEntries?: readonly ToolchainEntry[]
}

/** 一个工作区的解析结果。 */
export interface ResolvedWorkspaceToolchain {
  /** 项目配置读结果（含诊断；坏 JSON 也不会抛）。 */
  readonly project: ProjectConfigRead
  /** 该工作区的登记表与默认解析。 */
  readonly workspace: WorkspaceToolchain
}

/**
 * 读项目配置 + 按优先级解析工具链。
 *
 * **不抛**：坏 JSON/坏字段回退全局并带回诊断；显式工具链路径覆盖即使无效也保留，
 * 由启动校验拒绝而不是静默换成全局那一套。
 * @param input - fs、工作区根、全局设置、平台、路径探测。
 * @returns 项目配置读结果 + 工具链。
 */
export async function resolveWorkspaceToolchain<T>(
  input: ResolveWorkspaceToolchainInput<T>,
): Promise<ResolvedWorkspaceToolchain> {
  const project = await readProjectConfig(input.fs, input.root, {
    platform: input.platform,
    ...(input.pathExists === undefined ? {} : { pathExists: input.pathExists }),
  })
  const workspace = workspaceToolchain({
    global: input.global,
    project: project.config,
    ...(input.extraEntries === undefined ? {} : { extraEntries: input.extraEntries }),
  })
  return { project, workspace }
}
